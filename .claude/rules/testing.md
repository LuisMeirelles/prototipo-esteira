---
description: Como testar mudanças neste projeto.
paths:
  - "app/test/**"
  - "app/server/**"
  - "app/web/**"
---

# Testes

- `npm test` (em `app/`) sobe o servidor em porta livre com banco temporário, roda `test/smoke.mjs`, depois `test/bridge.mjs` (a ponte local, com `test/fake-claude.mjs` num pty real; precisa de `python3`) e apaga tudo. Não precisa de Docker nem de `.env`. Termina com `TUDO OK` ou `N FALHAS` e o código de saída reflete isso.
- `test/run.mjs` também sobe `test/fake-groq.mjs` (um "Groq" de mentira, com `GET /__last` para conferir a última requisição) e passa `GROQ_API_KEY`/`GROQ_BASE_URL` ao servidor; é assim que o `/resumir` é testado, sem rede nem chave de verdade. O caso `summary_off` (sem chave) e o timeout de 45 s não são cobertos.
- O teste cobre API, WebSocket, autenticação, autorização, CSRF, upload e limites. **Não cobre a interface**: veja o frontend no navegador antes de dizer que funciona.
- Todo comportamento novo ganha asserções em `test/smoke.mjs` (`ok(condição, 'descrição')`), e todo controle de segurança novo ganha o caso de ataque: sem sessão (401), outro usuário (403), `Origin` errado (403), entrada inválida (400), abuso (429).
- Os limites de taxa são por IP; o teste varia o IP com o cabeçalho `x-forwarded-for` (o app tem `trustProxy`) para não esbarrar no limite de cadastro. Use o parâmetro `ip` de `req()` ao criar muitos usuários.
- Quem escreve teste novo não deve depender da ordem de mensagens de outros trechos: crie os próprios dados.
- Os limites por conta também valem no teste (ex.: 5 recuperações por usuário em 15 min): um teste de corrida com muitas requisições esbarra em 429. Para envelhecer sessões, tokens ou códigos no teste, o `smoke.mjs` abre o mesmo `DATA_DIR` com `node:sqlite` e altera as datas (veja o trecho de "lembrar de mim" e do reset).
- Para a interface do chat há `npm run test:ui` (`test/ui.mjs`): login, cadastro, código de recuperação, `/usuarios` e reset, no Chrome headless (precisa de Chrome/Chromium; fora do `npm test`). Mexeu em `index.html`/`app.js` do login, perfil ou `/usuarios`? Rode e atualize o teste. Ele cobre só esses fluxos, não mensagens, enquete etc. A técnica, para quem precisar dirigir outra tela: suba o servidor descartável com `PUBLIC_ORIGIN=http://127.0.0.1:PORTA` e dirija o Chrome headless por CDP nesse endereço. O cookie `__Host-sid` com `Secure` é aceito em loopback, então login, cadastro e `/usuarios` funcionam sem Caddy. Cuidado: `Page.navigate` só para outra URL com `#` na mesma página não recarrega, e `offsetParent` é `null` em elementos `position: fixed` (use `getClientRects`).
- Para a aba Local há `npm run test:browser` (`test/browser.mjs`): sobe um servidor estático com `app/web` e a mesma CSP do chat, duas pontes com `bash` no lugar do `claude` e dirige o Chrome headless por CDP com teclas reais. Rode depois de mexer em `fake.js`, `bridge.mjs`, `style.css` ou `web/vendor/`. Ele não cobre o `claude` real nem a interface do chat, e precisa de Chrome/Chromium (`CHROME_BIN` para apontar o binário).
- Falha de teste não se resolve afrouxando a asserção nem o controle de segurança: corrija o código, ou explique por que a expectativa mudou.
- Antes de concluir: `npm run check` e `npm test`. Para produção, também `npm run build` (o bundle pode quebrar mesmo com o dev passando) e, se o Docker mudou, subir e olhar `docker compose ps` / logs.
