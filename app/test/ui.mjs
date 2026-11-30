// Teste de interface do chat no Chrome headless: `npm run test:ui`. Fora do `npm test` porque precisa de
// Chrome/Chromium (`CHROME_BIN` aponta o binário). Sobe um servidor descartável em http://127.0.0.1 (o cookie
// `__Host-sid` com Secure é aceito em loopback, então não precisa de Caddy) e dirige a página por CDP.
// Cobre: cadastro e tela do código de recuperação, /usuarios (admin), novo código no perfil, link de reset
// (tela, token fora da barra, senha curta, uso único) e "esqueci a senha" com código.
// NÃO cobre: Safari/Firefox, celular, o botão de copiar (clipboard) nem o resto do chat (mensagens, enquete…).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, msg) => { console.log(c ? 'PASS' : 'FAIL', msg); if (!c) fails++; };

const chromeBin = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  .filter(Boolean)
  .find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
if (!chromeBin) {
  console.log('Chrome/Chromium não encontrado (defina CHROME_BIN): teste de interface pulado.');
  process.exit(0);
}

const port = await new Promise((resolvePort) => {
  const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolvePort(port)); });
});
const ORIGIN = `http://127.0.0.1:${port}`;
const INVITE = 'convite-ui-123';
const CODE_RE = /^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/;
const dir = mkdtempSync(join(tmpdir(), 'chat-ui-'));
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), DATA_DIR: dir, PUBLIC_ORIGIN: ORIGIN, INVITE_CODE: INVITE, NODE_ENV: 'test' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'chrome')}`, '--window-size=1300,850', 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let cdpPort;
  for (let i = 0; i < 100 && !cdpPort; i++) {
    try { cdpPort = readFileSync(join(dir, 'chrome/DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await sleep(100); }
  }
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === 'page'); } catch { await sleep(100); }
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let n = 0;
  const pending = new Map();
  const logs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
    else if (d.method === 'Runtime.consoleAPICalled') logs.push(d.params.args.map((a) => a.value ?? a.description).join(' '));
    else if (d.method === 'Log.entryAdded') logs.push(d.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((r) => { const id = ++n; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable'); await send('Network.enable');

  const q = JSON.stringify;
  // getClientRects e não offsetParent: este é null em elementos `position: fixed` (modais)
  const vis = (id) => ev(`(() => { const e = document.getElementById(${q(id)}); return !!e && !e.hidden && e.getClientRects().length > 0; })()`);
  const waitVis = (id) => waitFor(() => vis(id));
  const fill = (id, v) => ev(`document.getElementById(${q(id)}).value = ${q(v)}`);
  const click = (id) => ev(`document.getElementById(${q(id)}).click()`);
  const submit = () => ev(`document.getElementById('auth-form').requestSubmit()`);
  const text = (id) => ev(`document.getElementById(${q(id)}).textContent`);
  const errorHas = (s) => waitFor(() => ev(`document.getElementById('login-error').textContent.includes(${q(s)})`));
  // Navegar de "/" para "/#x" é só troca de fragmento (a página não recarrega): sempre sai por about:blank
  const go = async (url) => {
    await send('Page.navigate', { url: 'about:blank' });
    await sleep(100);
    await send('Page.navigate', { url });
  };
  const post = (path, body, ip) => fetch(ORIGIN + path, {
    method: 'POST',
    headers: { origin: ORIGIN, 'x-requested-with': 'chat', 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });
  for (let i = 0; i < 50 && !(await fetch(ORIGIN + '/').then((r) => r.ok).catch(() => false)); i++) await sleep(100);

  // ---- cadastro do admin (1ª conta) e tela do código ----
  await go(ORIGIN + '/');
  ok(await waitVis('auth-form'), 'login aparece');
  ok(await vis('tab-forgot'), 'link "esqueci a senha" visível no login');
  await click('tab-register');
  await fill('auth-user', 'admin1'); await fill('auth-pass', 'senha-admin-1'); await fill('auth-invite', INVITE);
  await submit();
  ok(await waitVis('recovery-view'), 'após cadastrar aparece a tela do código de recuperação');
  const code = await text('recovery-code');
  ok(CODE_RE.test(code), `código no formato esperado (${code})`);
  ok(!(await vis('auth-form')), 'formulário some enquanto mostra o código');
  await click('recovery-done');
  ok(await waitVis('app'), '"guardei, continuar" entra no chat');

  // ---- /usuarios (admin) ----
  ok((await post('/auth/register', { username: 'zeca', password: 'senha-zeca-1', invite: INVITE }, '10.1.0.1')).status === 200, 'segundo usuário criado');
  await go(ORIGIN + '/');
  await waitVis('app');
  const typeCmd = (v) => ev(`(() => { const i = document.querySelector('textarea'); i.focus(); i.value = ${q(v)}; i.setSelectionRange(${v.length}, ${v.length}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  ok(await waitFor(async () => { await typeCmd('/usu'); return ev(`[...document.querySelectorAll('#cmd-pop *')].some((e) => e.textContent === '/usuarios')`); }), 'comando /usuarios aparece para o admin');
  await ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  // o Enter acima aceita a sugestão; o segundo executa o comando
  await typeCmd('/usuarios');
  await ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  ok(await waitVis('users-modal'), '/usuarios abre o painel');
  ok(await ev(`document.querySelectorAll('#users-list .users-row').length === 1 && document.getElementById('users-list').textContent.includes('@zeca')`), 'lista só as outras pessoas (sem o próprio admin)');
  await ev(`document.querySelector('#users-list .users-row button').click()`);
  ok(await waitVis('reset-url'), 'gera o link de reset');
  const url = await ev(`document.getElementById('reset-url').value`);
  ok(url.startsWith(`${ORIGIN}/#reset=`) && /#reset=[A-Za-z0-9_-]{43}$/.test(url), 'link no formato esperado');
  await click('users-close');
  ok(!(await vis('users-modal')) && (await ev(`document.getElementById('reset-url').value`)) === '', 'fechar o painel apaga o link da tela');

  // ---- perfil: novo código de recuperação ----
  await ev(`document.getElementById('profile-modal').hidden = false; document.querySelectorAll('#profile-modal details')[1].open = true`);
  await fill('rc-pass', 'errada-errada'); await click('rc-save');
  ok(await waitFor(() => ev(`document.getElementById('rc-msg').textContent.includes('senha atual incorreta')`)), 'perfil: senha errada é recusada');
  await fill('rc-pass', 'senha-admin-1'); await click('rc-save');
  ok((await waitVis('rc-code')) && CODE_RE.test(await text('rc-code')), 'perfil: gera um código novo com a senha certa');
  await click('profile-close');
  await ev(`document.getElementById('profile-modal').hidden = false`);
  ok(!(await vis('rc-code')), 'perfil: o código some ao fechar e reabrir (sessão esquecida aberta não o revela)');

  // ---- quem esqueceu a senha abre o link do admin (outro navegador: sem cookies) ----
  await send('Network.clearBrowserCookies');
  await go(url);
  ok(await waitVis('auth-form'), 'link de reset abre a tela de nova senha');
  ok(!(await vis('auth-user')) && !(await vis('tab-login')) && (await text('auth-pass-label')).includes('nova senha'), 'reset: sem campo de usuário nem abas, rótulo "nova senha"');
  ok((await ev('location.hash')) === '', 'o token sai da barra de endereço');
  await fill('auth-pass', 'curta'); await submit();
  ok(await errorHas('senha inválida'), 'senha curta mostra erro');
  await fill('auth-pass', 'senha-nova-zeca-1');
  await waitFor(() => ev(`!document.getElementById('auth-submit').disabled`));
  await submit();
  ok(await waitVis('app'), 'a senha curta não gastou o link: a válida define a senha e entra no chat');
  await send('Network.clearBrowserCookies');
  await go(url);
  await waitVis('auth-form');
  await fill('auth-pass', 'outra-senha-123'); await submit();
  ok(await errorHas('inválido, expirado ou já usado'), 'link usado de novo é recusado com mensagem clara');
  // colar um link novo na aba onde o chat já está aberto só muda o fragmento: a página precisa recarregar
  await send('Network.clearBrowserCookies');
  await go(ORIGIN + '/');
  await waitVis('auth-form');
  await ev(`location.hash = '#reset=' + 'A'.repeat(43)`);
  ok(await waitFor(async () => !(await vis('auth-user')) && (await text('auth-pass-label')).includes('nova senha')), 'colar o link na aba já aberta recarrega e abre o reset');

  // ---- esqueci a senha com o código ----
  await send('Network.clearBrowserCookies');
  await go(ORIGIN + '/');
  await waitVis('auth-form');
  await click('tab-forgot');
  ok((await vis('recover-row')) && !(await vis('invite-row')) && !(await vis('tab-forgot')), 'esqueci a senha: pede usuário, código e nova senha');
  // o código do cadastro foi substituído pelo gerado no perfil: o antigo tem de falhar
  await fill('auth-user', 'admin1'); await fill('auth-code', code); await fill('auth-pass', 'admin-senha-nova-2'); await submit();
  ok(await errorHas('código de recuperação incorretos'), 'código antigo (substituído no perfil) é recusado');

  const bad = logs.filter((l) => /refused|violat|Uncaught|TypeError|ReferenceError/i.test(l));
  ok(bad.length === 0, `sem erro de script nem violação de CSP no console${bad.length ? ': ' + bad.join(' | ') : ''}`);
} finally {
  try { ws?.close(); } catch {}
  chrome.kill();
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `${fails} FALHAS` : 'UI OK');
process.exit(fails ? 1 : 0);
