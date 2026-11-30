const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) {
    console.error(`Variável de ambiente obrigatória ausente: ${name}`);
    process.exit(1);
  }
  return v;
}

const inviteCode = required('INVITE_CODE');
if (inviteCode.length < 8) {
  console.error('INVITE_CODE precisa ter pelo menos 8 caracteres.');
  process.exit(1);
}

export const config = {
  isProd: env.NODE_ENV === 'production',
  port: Number(env.PORT ?? 3000),
  dataDir: env.DATA_DIR ?? './data',
  webDir: env.WEB_DIR ?? './web',
  origin: required('PUBLIC_ORIGIN').replace(/\/+$/, ''),
  inviteCode,
  // sem "lembrar de mim": cookie de sessão (some ao fechar o navegador) e validade curta também no servidor
  sessionTtlMs: 24 * 3600 * 1000,
  // "pra sempre" na prática: 400 dias é o teto que os navegadores aceitam para um cookie
  rememberTtlMs: 400 * 24 * 3600 * 1000,
  resetTokenTtlMs: 15 * 60_000,
  maxMessageLen: 4000,
  maxImageBytes: 6 * 1024 * 1024,
  maxImagesPerMessage: 4,
  // /resumir: sem chave o recurso fica desligado (503). A chave só existe aqui, no servidor.
  // O modelo e a URL base são de quem opera (env); nada vindo do cliente escolhe destino ou modelo.
  groqApiKey: env.GROQ_API_KEY ?? '',
  groqModel: env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  groqBaseUrl: (env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
};

export const origin = new URL(config.origin);
