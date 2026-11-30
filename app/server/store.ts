import { createHash, randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { db, tx } from './db.ts';
import { config } from './config.ts';

export interface UserRow {
  id: number;
  username: string;
  name: string;
  avatar_id: string | null;
  is_admin: number;
}
export interface PublicUser {
  id: number;
  username: string;
  name: string;
  avatar: string | null;
}
export interface MessageView {
  id: number;
  userId: number;
  body: string;
  replyTo: { id: number; userId: number; snippet: string | null } | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
  mentions: { username: string; id: number }[];
  everyone: boolean;
  images: { id: string; w: number; h: number }[];
  reactions: { emoji: string; userIds: number[] }[];
}

const now = () => Date.now();

/* ---------- nomes ---------- */

// Apenas letras latinas, números e pontuação simples: impede homóglifos (cirílico etc.),
// caracteres de controle e bidi que permitiriam se passar por outra pessoa.
export function cleanName(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[^\p{Script=Latin}\p{N} ._'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32)
    .trim();
}
const nameKey = (n: string) => n.normalize('NFKC').toLowerCase();

function freeName(base: string, selfId: number | null): string | null {
  const taken = db.prepare('SELECT id FROM users WHERE name_key = ?');
  for (let i = 1; i <= 50; i++) {
    const cand = i === 1 ? base : `${base.slice(0, 29)} ${i}`;
    const row = taken.get(nameKey(cand)) as { id: number } | undefined;
    if (!row || row.id === selfId) return cand;
  }
  return null;
}

/* ---------- usuários ---------- */

export function publicUser(u: UserRow): PublicUser {
  return { id: u.id, username: u.username, name: u.name, avatar: u.avatar_id };
}

const USER_COLS = 'id, username, name, avatar_id, is_admin';

export function getUser(id: number): UserRow | undefined {
  return db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(id) as unknown as UserRow | undefined;
}

export function findUserForLogin(username: string) {
  return db.prepare(`SELECT ${USER_COLS}, password_hash FROM users WHERE username = ?`).get(username) as unknown as
    | (UserRow & { password_hash: string })
    | undefined;
}

/** Retorna undefined se o usuário já existe. A primeira conta criada vira admin. */
export function createUser(username: string, passwordHash: string): UserRow | undefined {
  return tx(() => {
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return undefined;
    const name = freeName(cleanName(username) || 'Usuario', null);
    if (!name) throw new Error('sem nome livre');
    const first = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c === 0;
    const r = db
      .prepare(
        'INSERT INTO users (username, password_hash, is_admin, name, name_key, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(username, passwordHash, first ? 1 : 0, name, nameKey(name), now());
    return getUser(Number(r.lastInsertRowid))!;
  });
}

export function setPasswordHash(userId: number, hash: string) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
}

/** Hash do código de recuperação (SHA-256 basta: o código tem 80 bits aleatórios, não é uma senha humana). */
export const hashRecovery = (normalized: string) => createHash('sha256').update(normalized).digest('hex');

export function setRecoveryHash(userId: number, hash: string) {
  db.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').run(hash, userId);
}

export function findUserForRecovery(username: string) {
  return db.prepare('SELECT id, username, recovery_hash FROM users WHERE username = ?').get(username) as unknown as
    | { id: number; username: string; recovery_hash: string | null }
    | undefined;
}

/** Um link por pessoa: gerar outro invalida o anterior. Devolve o token em claro (só existe aqui, nunca no banco). */
export function createResetToken(userId: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT OR REPLACE INTO reset_tokens (token_hash, user_id, expires_at) VALUES (?,?,?)').run(
    hashToken(token),
    userId,
    now() + config.resetTokenTtlMs,
  );
  db.prepare('DELETE FROM reset_tokens WHERE user_id = ? AND token_hash != ?').run(userId, hashToken(token));
  return token;
}

export function peekResetToken(token: string): { userId: number; username: string } | undefined {
  const r = db
    .prepare(
      `SELECT u.id AS userId, u.username FROM reset_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND t.expires_at > ?`,
    )
    .get(hashToken(token), now()) as { userId: number; username: string } | undefined;
  return r;
}

/** Uso único e atômico: só quem apagar a linha ganha o direito de trocar a senha. */
export function consumeResetToken(token: string): boolean {
  const r = db.prepare('DELETE FROM reset_tokens WHERE token_hash = ? AND expires_at > ?').run(hashToken(token), now());
  return Number(r.changes) > 0;
}

/** Senha nova por recuperação/reset: troca o hash, derruba todas as sessões e invalida links pendentes. */
export function replacePassword(userId: number, hash: string) {
  setPasswordHash(userId, hash);
  deleteUserSessions(userId);
  db.prepare('DELETE FROM reset_tokens WHERE user_id = ?').run(userId);
}

/**
 * Recuperação por código, atômica: só troca se o hash do código ainda for o que foi conferido (compare-and-swap).
 * Sem `await` aqui dentro, então duas requisições com o mesmo código nunca ganham as duas.
 */
export function recoverPassword(userId: number, oldRecoveryHash: string, passwordHash: string, newRecoveryHash: string): boolean {
  return tx(() => {
    const r = db
      .prepare('UPDATE users SET recovery_hash = ? WHERE id = ? AND recovery_hash = ?')
      .run(newRecoveryHash, userId, oldRecoveryHash);
    if (Number(r.changes) !== 1) return false;
    replacePassword(userId, passwordHash);
    return true;
  });
}

export function setAdmin(userId: number, on: boolean) {
  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(on ? 1 : 0, userId);
}

/** Encerra as sessões do usuário, exceto (opcionalmente) a atual. */
export function deleteUserSessions(userId: number, exceptToken?: string) {
  if (exceptToken) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, hashToken(exceptToken));
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

/** Retorna false se o nome já pertence a outra pessoa. */
export function renameUser(id: number, rawName: string): boolean {
  const name = cleanName(rawName);
  if (name.length < 2) return false;
  return tx(() => {
    const taken = db.prepare('SELECT id FROM users WHERE name_key = ?').get(nameKey(name)) as { id: number } | undefined;
    if (taken && taken.id !== id) return false;
    db.prepare('UPDATE users SET name = ?, name_key = ? WHERE id = ?').run(name, nameKey(name), id);
    return true;
  });
}

export function setAvatar(userId: number, mediaId: string): string | null {
  const old = (db.prepare('SELECT avatar_id FROM users WHERE id = ?').get(userId) as { avatar_id: string | null }).avatar_id;
  db.prepare('UPDATE users SET avatar_id = ? WHERE id = ?').run(mediaId, userId);
  if (old) removeMedia(old);
  return old;
}

export function listUsers(): PublicUser[] {
  return (db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY name_key`).all() as unknown as UserRow[]).map(publicUser);
}

/* ---------- sessões ---------- */

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export function createSession(userId: number, ttlMs: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').run(
    hashToken(token),
    userId,
    now(),
    now() + ttlMs,
  );
  return token;
}

export function sessionUser(token: string): UserRow | undefined {
  return db
    .prepare(
      `SELECT u.id, u.username, u.name, u.avatar_id, u.is_admin FROM sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(hashToken(token), now()) as unknown as UserRow | undefined;
}

/**
 * Sessão de "lembrar de mim" (criada com a validade longa; sessões antigas de 7 dias e as curtas não contam,
 * senão seriam promovidas sem a pessoa ter marcado nada): empurra a validade de volta para o máximo, no
 * máximo uma vez por dia, para só deslogar quem ficar 400 dias sem abrir o chat. Sessão curta nunca renova.
 * Devolve true se renovou (aí o cookie também precisa ser reenviado).
 */
export function renewRememberedSession(token: string): boolean {
  const t = now();
  const r = db
    .prepare(
      `UPDATE sessions SET expires_at = ?
       WHERE token_hash = ? AND expires_at > ? AND expires_at - created_at >= ? AND expires_at < ?`,
    )
    .run(t + config.rememberTtlMs, hashToken(token), t, config.rememberTtlMs, t + config.rememberTtlMs - 24 * 3600_000);
  return Number(r.changes) > 0;
}

export function deleteSession(token: string) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function purgeSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
  db.prepare('DELETE FROM reset_tokens WHERE expires_at <= ?').run(now());
}

/* ---------- mídia ---------- */

export function mediaPath(id: string) {
  return join(config.dataDir, 'media', `${id}.webp`);
}

export function addMedia(id: string, userId: number, kind: 'image' | 'avatar', w: number, h: number) {
  db.prepare('INSERT INTO media (id, user_id, kind, width, height, created_at) VALUES (?,?,?,?,?,?)').run(
    id,
    userId,
    kind,
    w,
    h,
    now(),
  );
}

export function removeMedia(id: string) {
  db.prepare('DELETE FROM media WHERE id = ?').run(id);
  unlink(mediaPath(id)).catch(() => {});
}

export function getMedia(id: string) {
  return db.prepare('SELECT id, user_id, kind, message_id FROM media WHERE id = ?').get(id) as
    | { id: string; user_id: number; kind: string; message_id: number | null }
    | undefined;
}

/** Remove uploads que nunca foram anexados a uma mensagem. */
export function purgeOrphanMedia() {
  const rows = db
    .prepare("SELECT id FROM media WHERE kind = 'image' AND message_id IS NULL AND created_at < ?")
    .all(now() - 3600_000) as { id: string }[];
  for (const r of rows) removeMedia(r.id);
}

/* ---------- mensagens ---------- */

interface MsgRow {
  id: number;
  user_id: number;
  body: string;
  reply_to: number | null;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
}

const EVERYONE = new Set(['todos', 'all']);
export const RESERVED_USERNAMES = EVERYONE;

/** Tokens @usuario do texto (ignora código). Cada token vira candidatos do mais longo ao mais curto. */
function mentionCandidates(body: string): string[][] {
  const text = body.replace(/```[\s\S]*?```|`[^`\n]+`/g, ' ');
  const out: string[][] = [];
  for (const m of text.matchAll(/(?<![\w@.-])@([a-z0-9_.-]{3,24})/gi)) {
    let t = m[1]!.toLowerCase();
    const cands = [t];
    while (/[.-]$/.test(t) && t.length > 3) {
      t = t.slice(0, -1);
      cands.push(t);
    }
    out.push(cands);
  }
  return out;
}

const ph = (n: number) => Array(n).fill('?').join(',');

function buildViews(rows: MsgRow[]): { messages: MessageView[]; users: Record<number, PublicUser> } {
  if (rows.length === 0) return { messages: [], users: {} };
  const ids = rows.map((r) => r.id);

  const media = db
    .prepare(`SELECT id, message_id, width, height FROM media WHERE message_id IN (${ph(ids.length)}) ORDER BY created_at`)
    .all(...ids) as { id: string; message_id: number; width: number; height: number }[];
  const reacts = db
    .prepare(`SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN (${ph(ids.length)}) ORDER BY rowid`)
    .all(...ids) as { message_id: number; user_id: number; emoji: string }[];

  const replyIds = [...new Set(rows.map((r) => r.reply_to).filter((x): x is number => x != null))];
  const replies = new Map<number, MsgRow>();
  if (replyIds.length) {
    const rr = db
      .prepare('SELECT id, user_id, body, reply_to, created_at, edited_at, deleted_at FROM messages WHERE id IN (' + ph(replyIds.length) + ')')
      .all(...replyIds) as unknown as MsgRow[];
    for (const r of rr) replies.set(r.id, r);
  }

  const perMsg = rows.map((r) => (r.deleted_at ? [] : mentionCandidates(r.body)));
  const allCands = [...new Set(perMsg.flat(2))].filter((c) => !EVERYONE.has(c));
  const byName = new Map<string, number>();
  if (allCands.length) {
    const found = db
      .prepare(`SELECT id, username FROM users WHERE username IN (${ph(allCands.length)})`)
      .all(...allCands) as unknown as { id: number; username: string }[];
    for (const u of found) byName.set(u.username, u.id);
  }

  const userIds = new Set<number>();
  const messages = rows.map((r, idx): MessageView => {
    userIds.add(r.user_id);
    const mentions: { username: string; id: number }[] = [];
    let everyone = false;
    for (const cands of perMsg[idx]!) {
      const hit = cands.find((c) => EVERYONE.has(c) || byName.has(c));
      if (!hit) continue;
      if (EVERYONE.has(hit)) everyone = true;
      else if (!mentions.some((x) => x.username === hit)) mentions.push({ username: hit, id: byName.get(hit)! });
    }
    const deleted = r.deleted_at != null;
    let replyTo: MessageView['replyTo'] = null;
    if (r.reply_to != null) {
      const p = replies.get(r.reply_to);
      if (p) {
        userIds.add(p.user_id);
        replyTo = { id: p.id, userId: p.user_id, snippet: p.deleted_at ? null : p.body.slice(0, 120) };
      }
    }
    const byEmoji = new Map<string, number[]>();
    if (!deleted) {
      for (const x of reacts) {
        if (x.message_id !== r.id) continue;
        const list = byEmoji.get(x.emoji) ?? [];
        list.push(x.user_id);
        byEmoji.set(x.emoji, list);
      }
    }
    return {
      id: r.id,
      userId: r.user_id,
      body: deleted ? '' : r.body,
      replyTo,
      createdAt: r.created_at,
      editedAt: r.edited_at,
      deleted,
      mentions,
      everyone,
      images: deleted ? [] : media.filter((m) => m.message_id === r.id).map((m) => ({ id: m.id, w: m.width, h: m.height })),
      reactions: [...byEmoji].map(([emoji, userIds]) => ({ emoji, userIds })),
    };
  });

  const users: Record<number, PublicUser> = {};
  for (const id of userIds) {
    const u = getUser(id);
    if (u) users[id] = publicUser(u);
  }
  return { messages, users };
}

const MSG_COLS = 'id, user_id, body, reply_to, created_at, edited_at, deleted_at';

export function listMessages(before: number | null, limit: number) {
  const rows = (
    before
      ? db.prepare(`SELECT ${MSG_COLS} FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`).all(before, limit)
      : db.prepare(`SELECT ${MSG_COLS} FROM messages ORDER BY id DESC LIMIT ?`).all(limit)
  ) as unknown as MsgRow[];
  const out = buildViews(rows.reverse());
  return { ...out, hasMore: rows.length === limit };
}

export function getMessageView(id: number) {
  const row = db.prepare(`SELECT ${MSG_COLS} FROM messages WHERE id = ?`).get(id) as MsgRow | undefined;
  if (!row) return undefined;
  const { messages, users } = buildViews([row]);
  return { message: messages[0]!, users };
}

export function rawMessage(id: number) {
  return db.prepare(`SELECT ${MSG_COLS} FROM messages WHERE id = ?`).get(id) as MsgRow | undefined;
}

/** Mensagens não apagadas a partir de `fromId`, só as `limit` mais recentes (ordem cronológica), para o /resumir. */
export function messagesSince(fromId: number, limit: number) {
  const rows = db
    .prepare(
      `SELECT m.id, m.user_id, m.body, m.created_at,
              (SELECT COUNT(*) FROM media WHERE message_id = m.id) AS images
       FROM messages m WHERE m.id >= ? AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT ?`,
    )
    .all(fromId, limit) as unknown as { id: number; user_id: number; body: string; created_at: number; images: number }[];
  const total = (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id >= ? AND deleted_at IS NULL').get(fromId) as unknown as { n: number }).n;
  return { rows: rows.reverse(), total };
}

/** Retorna null se alguma imagem não pertence ao usuário ou já foi usada. */
export function createMessage(userId: number, body: string, replyTo: number | null, imageIds: string[]): number | null {
  return tx(() => {
    for (const mid of imageIds) {
      const m = db
        .prepare("SELECT 1 FROM media WHERE id = ? AND user_id = ? AND kind = 'image' AND message_id IS NULL")
        .get(mid, userId);
      if (!m) return null;
    }
    const r = db
      .prepare('INSERT INTO messages (user_id, body, reply_to, created_at) VALUES (?,?,?,?)')
      .run(userId, body, replyTo, now());
    const id = Number(r.lastInsertRowid);
    for (const mid of imageIds) db.prepare('UPDATE media SET message_id = ? WHERE id = ?').run(id, mid);
    return id;
  });
}

export function editMessage(id: number, body: string) {
  db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ? AND deleted_at IS NULL').run(body, now(), id);
}

/** Devolve true se a mensagem estava fixada (apagar desafixa, e o chamador precisa avisar os clientes). */
export function deleteMessage(id: number): boolean {
  const imgs = db.prepare('SELECT id FROM media WHERE message_id = ?').all(id) as { id: string }[];
  let wasPinned = false;
  tx(() => {
    db.prepare("UPDATE messages SET body = '', deleted_at = ? WHERE id = ?").run(now(), id);
    db.prepare('DELETE FROM reactions WHERE message_id = ?').run(id);
    wasPinned = Number(db.prepare('DELETE FROM message_pins WHERE message_id = ?').run(id).changes) > 0;
  });
  for (const i of imgs) removeMedia(i.id);
  return wasPinned;
}

/* ---------- fixadas ---------- */

export const MAX_PINS = 5;

export interface PinView {
  id: number;
  userId: number; // autor da mensagem
  snippet: string;
  images: number;
  createdAt: number;
  pinnedBy: number;
  pinnedAt: number;
}

/** Mais recente primeiro. O texto vem da mensagem atual (editar atualiza), nunca de uma cópia. */
export function listPins(): PinView[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.user_id, m.body, m.created_at, p.user_id AS pinned_by, p.created_at AS pinned_at,
        (SELECT COUNT(*) FROM media x WHERE x.message_id = m.id AND x.kind = 'image') AS images
       FROM message_pins p JOIN messages m ON m.id = p.message_id
       WHERE m.deleted_at IS NULL ORDER BY p.created_at DESC, p.message_id DESC`,
    )
    .all() as unknown as {
    id: number;
    user_id: number;
    body: string;
    created_at: number;
    pinned_by: number;
    pinned_at: number;
    images: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    snippet: r.body.replace(/\s+/g, ' ').trim().slice(0, 200),
    images: Number(r.images),
    createdAt: r.created_at,
    pinnedBy: r.pinned_by,
    pinnedAt: r.pinned_at,
  }));
}

export function isPinned(messageId: number): boolean {
  return !!db.prepare('SELECT 1 FROM message_pins WHERE message_id = ?').get(messageId);
}

/** 'full' se já há MAX_PINS (repetir uma já fixada não conta). Contagem e insert na mesma transação. */
export function pinMessage(messageId: number, userId: number): 'ok' | 'full' {
  return tx(() => {
    if (isPinned(messageId)) return 'ok';
    const n = (db.prepare('SELECT COUNT(*) AS c FROM message_pins').get() as unknown as { c: number }).c;
    if (n >= MAX_PINS) return 'full';
    db.prepare('INSERT INTO message_pins (message_id, user_id, created_at) VALUES (?,?,?)').run(messageId, userId, now());
    return 'ok';
  });
}

export function unpinMessage(messageId: number) {
  db.prepare('DELETE FROM message_pins WHERE message_id = ?').run(messageId);
}

/* ---------- reações ---------- */

const MAX_EMOJIS_PER_MESSAGE = 12;
const MAX_REACTIONS_PER_USER = 3;

export function toggleReaction(messageId: number, userId: number, emoji: string, on: boolean): boolean {
  if (on) {
    const distinct = db
      .prepare('SELECT COUNT(DISTINCT emoji) AS c FROM reactions WHERE message_id = ?')
      .get(messageId) as { c: number };
    const has = db.prepare('SELECT 1 FROM reactions WHERE message_id = ? AND emoji = ?').get(messageId, emoji);
    if (!has && distinct.c >= MAX_EMOJIS_PER_MESSAGE) return false;
    // sem teto por usuário, uma pessoa sozinha enche a mensagem de emojis
    const mine = db
      .prepare('SELECT COUNT(*) AS c FROM reactions WHERE message_id = ? AND user_id = ?')
      .get(messageId, userId) as { c: number };
    const mineHas = db
      .prepare('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .get(messageId, userId, emoji);
    if (!mineHas && mine.c >= MAX_REACTIONS_PER_USER) return false;
    db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?,?,?)').run(messageId, userId, emoji);
  } else {
    db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(messageId, userId, emoji);
  }
  return true;
}

/* ---------- enquete (no máximo uma ativa; encerrar = apagar) ---------- */

export interface PollView {
  id: number;
  userId: number;
  question: string;
  options: { label: string; userIds: number[] }[];
  createdAt: number;
  /** preenchido quando encerrada: a enquete fica só como resultado, sem aceitar votos */
  closedAt: number | null;
}

export function getPoll(): PollView | null {
  const p = db.prepare('SELECT id, user_id, question, created_at, closed_at FROM polls ORDER BY id DESC LIMIT 1').get() as
    | { id: number; user_id: number; question: string; created_at: number; closed_at: number | null }
    | undefined;
  if (!p) return null;
  const opts = db.prepare('SELECT idx, label FROM poll_options WHERE poll_id = ? ORDER BY idx').all(p.id) as {
    idx: number;
    label: string;
  }[];
  const votes = db.prepare('SELECT user_id, option_idx FROM poll_votes WHERE poll_id = ? ORDER BY rowid').all(p.id) as {
    user_id: number;
    option_idx: number;
  }[];
  return {
    id: p.id,
    userId: p.user_id,
    question: p.question,
    createdAt: p.created_at,
    closedAt: p.closed_at,
    options: opts.map((o) => ({ label: o.label, userIds: votes.filter((v) => v.option_idx === o.idx).map((v) => v.user_id) })),
  };
}

/** null se já existe uma enquete aberta (a checagem e o insert ficam na mesma transação). Uma já encerrada é substituída. */
export function createPoll(userId: number, question: string, options: string[]): PollView | null {
  return tx(() => {
    if (db.prepare('SELECT 1 FROM polls WHERE closed_at IS NULL LIMIT 1').get()) return null;
    db.exec('DELETE FROM polls');
    const id = Number(
      db.prepare('INSERT INTO polls (user_id, question, created_at) VALUES (?,?,?)').run(userId, question, Date.now())
        .lastInsertRowid,
    );
    const ins = db.prepare('INSERT INTO poll_options (poll_id, idx, label) VALUES (?,?,?)');
    options.forEach((label, i) => ins.run(id, i, label));
    return getPoll();
  });
}

export function rawPoll(id: number): { id: number; user_id: number; closed_at: number | null; options: number } | undefined {
  return db
    .prepare('SELECT p.id, p.user_id, p.closed_at, (SELECT COUNT(*) FROM poll_options o WHERE o.poll_id = p.id) AS options FROM polls p WHERE p.id = ?')
    .get(id) as unknown as { id: number; user_id: number; closed_at: number | null; options: number } | undefined;
}

export function votePoll(pollId: number, userId: number, optionIdx: number) {
  db.prepare(
    'INSERT INTO poll_votes (poll_id, user_id, option_idx) VALUES (?,?,?) ON CONFLICT (poll_id, user_id) DO UPDATE SET option_idx = excluded.option_idx',
  ).run(pollId, userId, optionIdx);
}

/** false se já estava encerrada (o UPDATE condicional evita encerrar duas vezes em corrida). */
export function closePoll(id: number): boolean {
  return Number(db.prepare('UPDATE polls SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(Date.now(), id).changes) > 0;
}

export function deletePoll(id: number) {
  db.prepare('DELETE FROM polls WHERE id = ?').run(id);
}
