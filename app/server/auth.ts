import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { allow } from './limits.ts';
import { DUMMY_HASH, hashPassword, verifyPassword } from './password.ts';
import { broadcast } from './hub.ts';
import {
  consumeResetToken,
  createSession,
  createUser,
  findUserForLogin,
  findUserForRecovery,
  hashRecovery,
  peekResetToken,
  publicUser,
  recoverPassword,
  replacePassword,
  RESERVED_USERNAMES,
  setRecoveryHash,
} from './store.ts';

export const SESSION_COOKIE = '__Host-sid';
export const USERNAME_RE = /^[a-z0-9_.-]{3,24}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

export function refreshSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: config.rememberTtlMs / 1000,
  });
}

// Sem "lembrar de mim" o cookie não tem Max-Age (morre ao fechar o navegador) e a sessão expira em 24 h no
// servidor; com ele, vale 400 dias (teto do cookie nos navegadores) nos dois lados e é renovado com o uso
// (store.ts). O servidor é quem manda: o cookie sozinho não prolonga nada.
function startSession(reply: FastifyReply, userId: number, remember: boolean) {
  const ttl = remember ? config.rememberTtlMs : config.sessionTtlMs;
  reply.setCookie(SESSION_COOKIE, createSession(userId, ttl), {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    ...(remember ? { maxAge: ttl / 1000 } : {}),
  });
}

// Alfabeto de 32 símbolos, só letras e dígitos (sem 0/O/1/I): 16 símbolos = 80 bits, e `& 31` não tem viés.
// Tem de sobreviver a normalizeRecovery, que descarta tudo que não é A-Z/0-9 (traços, espaços).
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normalizeRecovery = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Código novo só na memória: o texto para mostrar (uma vez) e o hash para gravar. */
function newRecoveryCode() {
  const bytes = randomBytes(16);
  const raw = Array.from(bytes, (b) => RECOVERY_ALPHABET[b & 31]!).join('');
  return { text: raw.replace(/(.{4})(?=.)/g, '$1-'), hash: hashRecovery(raw) };
}

/** Gera um código novo, grava só o hash e devolve o texto em claro (mostrado uma vez). */
export function issueRecoveryCode(userId: number): string {
  const c = newRecoveryCode();
  setRecoveryHash(userId, c.hash);
  return c.text;
}

export function passwordOk(password: unknown, username: string): password is string {
  return (
    typeof password === 'string' &&
    password.length >= PASSWORD_MIN &&
    password.length <= PASSWORD_MAX &&
    password.toLowerCase() !== username
  );
}

function safeEqual(a: string, b: string) {
  // compara hashes de tamanho fixo para não vazar o tamanho do código
  const x = Buffer.from(a.padEnd(256).slice(0, 256));
  const y = Buffer.from(b.padEnd(256).slice(0, 256));
  return timingSafeEqual(x, y) && a.length === b.length;
}

export function registerAuth(app: FastifyInstance) {
  const bad = (reply: FastifyReply, error: string, code = 400) => reply.code(code).send({ error });

  app.post('/auth/register', async (req: FastifyRequest, reply) => {
    if (!allow(`reg:${req.ip}`, 6, 10 * 60_000)) return bad(reply, 'rate_limited', 429);
    const b = (req.body ?? {}) as { username?: unknown; password?: unknown; invite?: unknown; remember?: unknown };

    if (typeof b.invite !== 'string' || !safeEqual(b.invite.trim(), config.inviteCode)) {
      return bad(reply, 'invalid_invite', 403);
    }
    const username = typeof b.username === 'string' ? b.username.trim().toLowerCase() : '';
    if (!USERNAME_RE.test(username) || RESERVED_USERNAMES.has(username)) return bad(reply, 'invalid_username');
    const password = b.password;
    if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      return bad(reply, 'invalid_password');
    }
    if (password.toLowerCase() === username) return bad(reply, 'invalid_password');

    const user = createUser(username, await hashPassword(password));
    if (!user) return bad(reply, 'username_taken', 409);
    startSession(reply, user.id, b.remember === true);
    broadcast({ t: 'user', user: publicUser(user) }); // quem está online passa a poder mencionar a nova pessoa
    return { ok: true, recoveryCode: issueRecoveryCode(user.id) };
  });

  app.post('/auth/login', async (req, reply) => {
    if (!allow(`login:${req.ip}`, 10, 60_000)) return bad(reply, 'rate_limited', 429);
    const b = (req.body ?? {}) as { username?: unknown; password?: unknown; remember?: unknown };
    const username = typeof b.username === 'string' ? b.username.trim().toLowerCase().slice(0, 64) : '';
    const password = typeof b.password === 'string' ? b.password.slice(0, PASSWORD_MAX) : '';
    if (!username || !password) return bad(reply, 'invalid_credentials', 401);
    // limite por conta contra tentativa de adivinhar a senha vindo de vários IPs
    if (!allow(`loginu:${username}`, 20, 15 * 60_000)) return bad(reply, 'rate_limited', 429);

    const user = findUserForLogin(username);
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) return bad(reply, 'invalid_credentials', 401);
    startSession(reply, user.id, b.remember === true);
    return { ok: true };
  });

  // "Esqueci a senha" com o código de recuperação. Mesma resposta para usuário inexistente, sem código
  // cadastrado e código errado; o limite por usuário (além do por IP) impede adivinhar o código de uma conta.
  app.post('/auth/recover', async (req, reply) => {
    if (!allow(`rec:${req.ip}`, 10, 15 * 60_000)) return bad(reply, 'rate_limited', 429);
    const b = (req.body ?? {}) as { username?: unknown; code?: unknown; password?: unknown };
    const username = typeof b.username === 'string' ? b.username.trim().toLowerCase().slice(0, 64) : '';
    const code = typeof b.code === 'string' ? normalizeRecovery(b.code.slice(0, 64)) : '';
    if (!username || !code) return bad(reply, 'invalid_recovery', 401);
    if (!allow(`recu:${username}`, 5, 15 * 60_000)) return bad(reply, 'rate_limited', 429);
    if (!passwordOk(b.password, username)) return bad(reply, 'invalid_password');

    const user = findUserForRecovery(username);
    const expected = Buffer.from(user?.recovery_hash ?? '0'.repeat(64));
    const given = Buffer.from(hashRecovery(code));
    const match = expected.length === given.length && timingSafeEqual(expected, given);
    if (!user || !user.recovery_hash || !match) return bad(reply, 'invalid_recovery', 401);

    // Conferir e queimar o código precisa ser uma operação só: entre a conferência acima e o fim do scrypt,
    // outra requisição com o mesmo código poderia passar. O hash da senha sai antes, e a troca é um
    // compare-and-swap síncrono no hash do código; quem perder a corrida leva o mesmo 401 de código errado.
    const fresh = newRecoveryCode();
    const passwordHash = await hashPassword(b.password);
    if (!recoverPassword(user.id, user.recovery_hash, passwordHash, fresh.hash)) {
      return bad(reply, 'invalid_recovery', 401);
    }
    startSession(reply, user.id, false);
    return { ok: true, recoveryCode: fresh.text }; // o código usado morre; este é o novo, o que está no banco
  });

  // Link de reset gerado por um admin (/api/users/:id/reset-link). O token vai no fragmento da URL (#reset=...),
  // que o navegador não envia ao servidor nem a logs; aqui ele chega no corpo.
  app.post('/auth/reset', async (req, reply) => {
    if (!allow(`reset:${req.ip}`, 10, 15 * 60_000)) return bad(reply, 'rate_limited', 429);
    const b = (req.body ?? {}) as { token?: unknown; password?: unknown };
    if (typeof b.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(b.token)) return bad(reply, 'invalid_token');
    const target = peekResetToken(b.token);
    if (!target) return bad(reply, 'invalid_token');
    // valida a senha antes de gastar o token, para um erro de digitação não invalidar o link
    if (!passwordOk(b.password, target.username)) return bad(reply, 'invalid_password');
    if (!consumeResetToken(b.token)) return bad(reply, 'invalid_token');
    replacePassword(target.userId, await hashPassword(b.password));
    startSession(reply, target.userId, false);
    return { ok: true };
  });
}

export const randomPassword = () => randomBytes(12).toString('base64url');
