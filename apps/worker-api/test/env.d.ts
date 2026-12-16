declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    WEB_ORIGIN?: string;
    MODE?: string;
  }
}
