import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { broadcast, dropSession, onlineUsers } from './hub.ts';
import { ImageError, processImage } from './images.ts';
import { issueRecoveryCode, PASSWORD_MAX, PASSWORD_MIN } from './auth.ts';
import { allow } from './limits.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { SummaryError, summarize, type SummaryLine } from './summary.ts';
import {
  addMedia,
  createMessage,
  closePoll,
  createPoll,
  deletePoll,
  getPoll,
  isPinned,
  MAX_PINS,
  listPins,
  pinMessage,
  unpinMessage,
  rawPoll,
  votePoll,
  deleteMessage,
  deleteSession,
  createResetToken,
  deleteUserSessions,
  findUserForLogin,
  setPasswordHash,
  editMessage,
  getMedia,
  getMessageView,
  getUser,
  listMessages,
  listUsers,
  mediaPath,
  messagesSince,
  publicUser,
  rawMessage,
  renameUser,
  setAvatar,
  toggleReaction,
  type UserRow,
} from './store.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: UserRow | null;
    sessionToken: string | null;
  }
}

const ID_RE = /^\d{1,12}$/;
const MEDIA_RE = /^[A-Za-z0-9_-]{24}$/;
// um único emoji (um grafema): sem isso a regex aceitava até 16 emojis colados em uma "reação"
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
function isSingleEmoji(s: string): boolean {
  return s.length <= 16 && EMOJI_RE.test(s) && [...GRAPHEMES.segment(s)].length === 1;
}
const EMOJI_RE = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️]{1,16}$/u;

function cleanBody(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > config.maxMessageLen * 2) return null;
  const s = raw
    .replace(/\r\n?/g, '\n')
    // controles (exceto \n e \t) e caracteres bidi que invertem o texto
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, '')
    .trim();
  return s.length <= config.maxMessageLen ? s : null;
}

// texto de uma linha (pergunta/opção da enquete): sem quebras, controles nem caracteres bidi
function cleanLine(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string' || raw.length > max * 2) return null;
  const s = raw
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/ +/g, ' ')
    .trim();
  return s.length >= 1 && s.length <= max ? s : null;
}
const POLL_QUESTION_MAX = 140;
const POLL_OPTION_MAX = 60;

const isAdmin = (u: UserRow) => u.is_admin === 1;

export function registerApi(app: FastifyInstance) {
  const me = (req: FastifyRequest, reply: FastifyReply): UserRow | null => {
    if (!req.user) {
      reply.code(401).send({ error: 'unauthorized' });
      return null;
    }
    return req.user;
  };
  const bad = (reply: FastifyReply, error: string, code = 400) => reply.code(code).send({ error });
  const limited = (reply: FastifyReply) => bad(reply, 'rate_limited', 429);

  app.get('/api/me', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    return { user: publicUser(u), admin: isAdmin(u), maxImages: config.maxImagesPerMessage, maxLen: config.maxMessageLen };
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.sessionToken) {
      deleteSession(req.sessionToken);
      dropSession(req.sessionToken);
    }
    reply.clearCookie('__Host-sid', { path: '/' });
    return { ok: true };
  });

  app.get('/api/users', async (req, reply) => {
    if (!me(req, reply)) return;
    return { users: listUsers() };
  });

  /* ---------- resumo (/resumir) ---------- */

  // Limites de custo e abuso: a cota do Groq é uma só para todos, então um usuário não pode esgotá-la sozinho.
  const SUM_MAX_MSGS = 200;
  const SUM_MAX_CHARS = 40_000;
  const summing = new Set<number>(); // uma chamada por vez por usuário
  const sumFmt = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  app.post('/api/summary', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const b = (req.body ?? {}) as { from?: unknown };
    if (typeof b.from !== 'string' || !ID_RE.test(b.from)) return bad(reply, 'invalid_body');
    if (!config.groqApiKey) return bad(reply, 'summary_off', 503);
    if (summing.has(u.id)) return limited(reply);
    if (!allow(`sum:${u.id}`, 4, 10 * 60_000) || !allow('sum:all:hour', 60, 60 * 60_000) || !allow('sum:all:day', 300, 24 * 3600_000)) {
      return limited(reply);
    }
    const { rows, total } = messagesSince(Number(b.from), SUM_MAX_MSGS);
    // do fim para o começo: se passar do teto de texto, resume só o trecho mais recente
    const lines: SummaryLine[] = [];
    let chars = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      const text = r.images ? `${r.body} [imagem]`.trim() : r.body;
      if (!text) continue;
      chars += text.length + 80;
      if (chars > SUM_MAX_CHARS) break;
      lines.unshift({ name: getUser(r.user_id)?.name ?? 'alguém', time: sumFmt.format(r.created_at), text });
    }
    if (!lines.length) return bad(reply, 'no_messages', 404);
    summing.add(u.id);
    try {
      return { summary: await summarize(lines), count: lines.length, total };
    } catch (e) {
      if (e instanceof SummaryError) return bad(reply, e.code, e.code === 'summary_timeout' ? 504 : 502);
      throw e;
    } finally {
      summing.delete(u.id);
    }
  });

  /* ---------- mensagens ---------- */

  app.get('/api/messages', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const q = req.query as { before?: string };
    const before = q.before && ID_RE.test(q.before) ? Number(q.before) : null;
    return { ...listMessages(before, 50), online: onlineUsers() };
  });

  app.post('/api/messages', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!allow(`msg:${u.id}`, 15, 10_000)) return limited(reply);
    const b = (req.body ?? {}) as { body?: unknown; replyTo?: unknown; images?: unknown };

    const body = cleanBody(b.body ?? '');
    if (body === null) return bad(reply, 'invalid_body');
    const images = Array.isArray(b.images) ? b.images : [];
    if (images.length > config.maxImagesPerMessage || !images.every((i) => typeof i === 'string' && MEDIA_RE.test(i))) {
      return bad(reply, 'invalid_images');
    }
    if (new Set(images).size !== images.length) return bad(reply, 'invalid_images');
    if (!body && images.length === 0) return bad(reply, 'empty');

    let replyTo: number | null = null;
    if (b.replyTo != null) {
      if (typeof b.replyTo !== 'number' || !Number.isInteger(b.replyTo)) return bad(reply, 'invalid_reply');
      const target = rawMessage(b.replyTo);
      if (!target || target.deleted_at) return bad(reply, 'invalid_reply');
      replyTo = target.id;
    }

    const id = createMessage(u.id, body, replyTo, images as string[]);
    if (id === null) return bad(reply, 'invalid_images');
    const v = getMessageView(id)!;
    broadcast({ t: 'msg', message: v.message, users: v.users });
    return { id };
  });

  app.patch('/api/messages/:id', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    if (!allow(`edit:${u.id}`, 30, 60_000)) return limited(reply);

    const m = rawMessage(Number(id));
    if (!m || m.deleted_at) return bad(reply, 'not_found', 404);
    if (m.user_id !== u.id) return bad(reply, 'forbidden', 403); // nem admin edita mensagem alheia

    const body = cleanBody((req.body as { body?: unknown } | null)?.body);
    if (body === null) return bad(reply, 'invalid_body');
    const current = getMessageView(m.id)!.message;
    if (!body && current.images.length === 0) return bad(reply, 'empty');

    editMessage(m.id, body);
    const v = getMessageView(m.id)!;
    broadcast({ t: 'edit', message: v.message });
    if (isPinned(m.id)) broadcast({ t: 'pins', pins: listPins() }); // a fixada mostra o texto atual
    return { ok: true };
  });

  app.delete('/api/messages/:id', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    if (!allow(`del:${u.id}`, 30, 60_000)) return limited(reply);

    const m = rawMessage(Number(id));
    if (!m || m.deleted_at) return bad(reply, 'not_found', 404);
    if (m.user_id !== u.id && !isAdmin(u)) return bad(reply, 'forbidden', 403);

    const wasPinned = deleteMessage(m.id);
    broadcast({ t: 'del', id: m.id });
    if (wasPinned) broadcast({ t: 'pins', pins: listPins() }); // apagar desafixa
    return { ok: true };
  });

  const react = (on: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const emoji = (req.body as { emoji?: unknown } | null)?.emoji;
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    if (typeof emoji !== 'string' || !isSingleEmoji(emoji)) return bad(reply, 'invalid_emoji');
    if (!allow(`react:${u.id}`, 60, 60_000)) return limited(reply);

    const m = rawMessage(Number(id));
    if (!m || m.deleted_at) return bad(reply, 'not_found', 404);
    if (!toggleReaction(m.id, u.id, emoji, on)) return bad(reply, 'too_many_reactions', 409);
    broadcast({ t: 'react', id: m.id, reactions: getMessageView(m.id)!.message.reactions });
    return { ok: true };
  };
  /* ---------- fixadas (qualquer usuário fixa e desafixa; no máximo MAX_PINS) ---------- */

  app.get('/api/pins', async (req, reply) => {
    if (!me(req, reply)) return;
    return { pins: listPins(), max: MAX_PINS };
  });

  const pin = (on: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    if (!allow(`pin:${u.id}`, 20, 60_000)) return limited(reply);
    const m = rawMessage(Number(id));
    if (!m || m.deleted_at) return bad(reply, 'not_found', 404);
    if (on) {
      if (pinMessage(m.id, u.id) === 'full') return bad(reply, 'too_many_pins', 409);
    } else {
      unpinMessage(m.id);
    }
    broadcast({ t: 'pins', pins: listPins() });
    return { ok: true };
  };
  app.put('/api/messages/:id/pin', pin(true));
  app.delete('/api/messages/:id/pin', pin(false));

  /* ---------- enquete ---------- */

  app.get('/api/poll', async (req, reply) => {
    if (!me(req, reply)) return;
    return { poll: getPoll() };
  });

  app.post('/api/poll', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!allow(`poll:${u.id}`, 3, 10 * 60_000)) return limited(reply);
    const b = (req.body ?? {}) as { question?: unknown; options?: unknown };
    const question = cleanLine(b.question, POLL_QUESTION_MAX);
    if (!question) return bad(reply, 'invalid_poll');
    if (!Array.isArray(b.options) || b.options.length < 2 || b.options.length > 4) return bad(reply, 'invalid_poll');
    const options = b.options.map((o) => cleanLine(o, POLL_OPTION_MAX));
    if (options.some((o) => o === null)) return bad(reply, 'invalid_poll');
    const labels = options as string[];
    if (new Set(labels.map((o) => o.toLowerCase())).size !== labels.length) return bad(reply, 'invalid_poll');
    const poll = createPoll(u.id, question, labels);
    if (!poll) return bad(reply, 'poll_exists', 409);
    broadcast({ t: 'poll', poll });
    return { ok: true };
  });

  app.put('/api/poll/:id/vote', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const option = (req.body as { option?: unknown } | null)?.option;
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    if (typeof option !== 'number' || !Number.isInteger(option)) return bad(reply, 'invalid_option');
    if (!allow(`pollvote:${u.id}`, 30, 60_000)) return limited(reply);
    const p = rawPoll(Number(id));
    if (!p) return bad(reply, 'not_found', 404);
    if (p.closed_at) return bad(reply, 'poll_closed', 409);
    if (option < 0 || option >= p.options) return bad(reply, 'invalid_option');
    votePoll(p.id, u.id, option);
    broadcast({ t: 'poll', poll: getPoll() });
    return { ok: true };
  });

  // só quem criou ou admin encerra (o resultado fica visível para todos) ou remove a enquete
  const pollOwned = (req: FastifyRequest, reply: FastifyReply, limitKey: string) => {
    const u = me(req, reply);
    if (!u) return null;
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) return void bad(reply, 'not_found', 404);
    if (!allow(`${limitKey}:${u.id}`, 10, 60_000)) return void limited(reply);
    const p = rawPoll(Number(id));
    if (!p) return void bad(reply, 'not_found', 404);
    if (p.user_id !== u.id && !isAdmin(u)) return void bad(reply, 'forbidden', 403);
    return p;
  };

  app.post('/api/poll/:id/close', async (req, reply) => {
    const p = pollOwned(req, reply, 'pollclose');
    if (!p) return;
    if (!closePoll(p.id)) return bad(reply, 'poll_closed', 409);
    broadcast({ t: 'poll', poll: getPoll() });
    return { ok: true };
  });

  app.delete('/api/poll/:id', async (req, reply) => {
    const p = pollOwned(req, reply, 'pollremove');
    if (!p) return;
    // remover só depois de encerrar: apagar uma enquete aberta descartaria os votos sem ninguém ver o resultado
    if (!p.closed_at) return bad(reply, 'poll_open', 409);
    deletePoll(p.id);
    broadcast({ t: 'poll', poll: null });
    return { ok: true };
  });

  app.put('/api/messages/:id/reactions', react(true));
  app.delete('/api/messages/:id/reactions', react(false));

  /* ---------- upload e perfil ---------- */

  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: config.maxImageBytes },
    (_req, body, done) => done(null, body),
  );

  app.post('/api/upload', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const kind = (req.query as { kind?: string }).kind;
    if (kind !== 'image' && kind !== 'avatar') return bad(reply, 'invalid_kind');
    if (!allow(`upload:${u.id}`, 12, 60_000)) return limited(reply);
    if (!Buffer.isBuffer(req.body)) return bad(reply, 'invalid_body');

    try {
      const img = await processImage(req.body, kind);
      addMedia(img.id, u.id, kind, img.width, img.height);
      if (kind === 'avatar') {
        setAvatar(u.id, img.id);
        const updated = publicUser(getUser(u.id)!);
        broadcast({ t: 'user', user: updated });
        return { user: updated };
      }
      return { id: img.id, w: img.width, h: img.height };
    } catch (e) {
      if (e instanceof ImageError) return bad(reply, 'invalid_image', 415);
      throw e;
    }
  });

  app.patch('/api/profile', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!allow(`profile:${u.id}`, 10, 60_000)) return limited(reply);
    const name = (req.body as { name?: unknown } | null)?.name;
    if (typeof name !== 'string') return bad(reply, 'invalid_name');
    if (!renameUser(u.id, name)) return bad(reply, 'name_unavailable', 409);
    const updated = publicUser(getUser(u.id)!);
    broadcast({ t: 'user', user: updated });
    return { user: updated };
  });

  app.post('/api/password', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!allow(`pw:${u.id}`, 8, 15 * 60_000)) return limited(reply);
    const b = (req.body ?? {}) as { current?: unknown; next?: unknown };
    if (typeof b.current !== 'string' || typeof b.next !== 'string') return bad(reply, 'invalid_password');
    if (b.next.length < PASSWORD_MIN || b.next.length > PASSWORD_MAX || b.next.toLowerCase() === u.username) {
      return bad(reply, 'invalid_password');
    }
    const row = findUserForLogin(u.username)!;
    if (!(await verifyPassword(b.current.slice(0, PASSWORD_MAX), row.password_hash))) {
      return bad(reply, 'wrong_password', 403);
    }
    setPasswordHash(u.id, await hashPassword(b.next));
    deleteUserSessions(u.id, req.sessionToken ?? undefined); // derruba os outros dispositivos
    return { ok: true };
  });

  // Novo código de recuperação (o anterior deixa de valer). Exige a senha: uma sessão esquecida aberta não basta.
  app.post('/api/recovery-code', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!allow(`rc:${u.id}`, 5, 15 * 60_000)) return limited(reply);
    const b = (req.body ?? {}) as { current?: unknown };
    if (typeof b.current !== 'string') return bad(reply, 'wrong_password', 403);
    const row = findUserForLogin(u.username)!;
    if (!(await verifyPassword(b.current.slice(0, PASSWORD_MAX), row.password_hash))) {
      return bad(reply, 'wrong_password', 403);
    }
    return { recoveryCode: issueRecoveryCode(u.id) };
  });

  // Admin gera um link de reset (uso único, curto) para quem perdeu a senha e o código. Não vale para outro
  // admin: senão um admin compromete o outro; admin que esquece a senha usa o código ou a CLI do servidor.
  app.post('/api/users/:id/reset-link', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    if (!isAdmin(u)) return bad(reply, 'forbidden', 403);
    if (!allow(`resetlink:${u.id}`, 20, 10 * 60_000)) return limited(reply);
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) return bad(reply, 'not_found', 404);
    const target = getUser(Number(id));
    if (!target) return bad(reply, 'not_found', 404);
    if (isAdmin(target)) return bad(reply, 'forbidden', 403);
    const token = createResetToken(target.id);
    return { url: `${config.origin}/#reset=${token}`, minutes: config.resetTokenTtlMs / 60_000, username: target.username };
  });

  /* ---------- mídia (autenticada) ---------- */

  app.get('/media/:id', async (req, reply) => {
    const u = me(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    if (!MEDIA_RE.test(id)) return bad(reply, 'not_found', 404);
    const m = getMedia(id);
    if (!m) return bad(reply, 'not_found', 404);
    // upload ainda não anexado a uma mensagem só é visível para quem enviou
    if (m.kind === 'image' && m.message_id === null && m.user_id !== u.id) return bad(reply, 'not_found', 404);

    const path = mediaPath(id);
    const st = await stat(path).catch(() => null);
    if (!st) return bad(reply, 'not_found', 404);
    return reply
      .header('content-type', 'image/webp')
      .header('content-length', st.size)
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .send(createReadStream(path));
  });
}
