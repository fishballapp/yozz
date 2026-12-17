const devOverride = (): string | undefined =>
  import.meta.env.DEV ? (globalThis as { __YOZZ_API_URL__?: string }).__YOZZ_API_URL__ : undefined;

export const getApiBaseUrl = (): string =>
  devOverride() ?? import.meta.env.VITE_API_URL ?? 'https://api.yozz.app';

export const isApiConfigured = (): boolean =>
  devOverride() !== undefined || import.meta.env.VITE_API_URL !== undefined;
