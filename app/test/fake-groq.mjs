// Groq de mentira para o teste do /resumir: guarda a última requisição (GET /__last) e responde conforme o texto.
import { createServer } from 'node:http';

export function startFakeGroq() {
  let last = null;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/__last') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(last));
    }
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    last = { url: req.url, headers: req.headers, body };
    const user = body.messages?.find((m) => m.role === 'user')?.content ?? '';
    const reply = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (user.includes('groq-falha')) return reply(500, { error: { message: `erro interno ecoando: ${user.slice(0, 80)}` } });
    if (user.includes('groq-vazio')) return reply(200, { choices: [{ message: { content: '' } }] });
    const answer = () => reply(200, { choices: [{ message: { content: '- resumo de teste' } }] });
    if (user.includes('groq-lento')) return void setTimeout(answer, 1500);
    answer();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}
