import { type MailAutoconfig, MailAutoconfigSchema } from '@yozz.app/vault-contract/autoconfig';
import { getApiBaseUrl } from '../vault/api-base-url';

export type AutoconfigLookup =
  | { readonly status: 'found'; readonly config: MailAutoconfig }
  | { readonly status: 'none' }
  | { readonly status: 'unavailable' };

export const domainOf = (address: string): string | null => {
  const at = address.lastIndexOf('@');
  if (at === -1) return null;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return /^[^\s@.]+(\.[^\s@.]+)+$/.test(domain) ? domain : null;
};

export const lookupMailServers = async (
  domain: string,
  fetchFn: typeof fetch = fetch,
): Promise<AutoconfigLookup> => {
  try {
    const url = `${getApiBaseUrl().replace(/\/+$/, '')}/api/v1/autoconfig?domain=${encodeURIComponent(domain)}`;
    const res = await fetchFn(url, { credentials: 'include' });
    if (res.status === 404) return { status: 'none' };
    if (!res.ok) return { status: 'unavailable' };
    const parsed = MailAutoconfigSchema.safeParse(await res.json());
    return parsed.success ? { status: 'found', config: parsed.data } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
};

export const usernameFor = (address: string, form: MailAutoconfig['username']): string =>
  form === 'localpart' ? address.slice(0, address.lastIndexOf('@')) : address;

const SOURCE_TEXT: Record<MailAutoconfig['source'], (d: string) => string> = {
  provider: d => `${d}'s published configuration`,
  ispdb: d => `the Thunderbird ISPDB entry for ${d}`,
  srv: d => `${d}'s DNS records`,
};

export const describeSource = (c: MailAutoconfig): string => SOURCE_TEXT[c.source](c.sourceDomain);
