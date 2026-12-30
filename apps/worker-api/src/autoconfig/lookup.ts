import type { MailAutoconfig, MailServer } from '@yozz.app/vault-contract/autoconfig';
import { type FetchLike, queryDns } from '../relay/resolve.ts';
import { parseClientConfig, usableServer, usernameForm } from './clientconfig.ts';

const AUTOCONFIG_TIMEOUT_MS = 4_000;
const DNS_RECORD_TYPE_MX = 15;
const DNS_RECORD_TYPE_SRV = 33;
const IMAP_TLS_PORT = 993 as const;
const SMTP_TLS_PORT = 465 as const;

const serverEndpoint = <Port extends 993 | 465>(host: string | null, port: Port) =>
  host ? { host, port } : null;

const buildMailAutoconfig = (
  imapHost: string | null,
  smtpHost: string | null,
  username: MailAutoconfig['username'],
  source: MailAutoconfig['source'],
  sourceDomain: string,
): MailAutoconfig | null =>
  !imapHost && !smtpHost
    ? null
    : {
        imap: serverEndpoint(imapHost, IMAP_TLS_PORT),
        smtp: serverEndpoint(smtpHost, SMTP_TLS_PORT),
        username,
        source,
        sourceDomain,
      };

const autoconfigCandidatesFor = (domain: string) =>
  [
    [`https://autoconfig.${domain}/mail/config-v1.1.xml`, 'provider'],
    [`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`, 'provider'],
    [`https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`, 'ispdb'],
  ] as const;

export const mxDomains = (mxHost: string): readonly string[] => {
  const labels = mxHost.toLowerCase().replace(/\.$/, '').split('.');
  return labels.length === 2
    ? [labels.join('.')]
    : Array.from({ length: Math.max(0, labels.length - 2) }, (_, index) =>
        labels.slice(index + 1).join('.'),
      );
};

export const srvTarget = (records: readonly string[], port: MailServer['port']): string | null => {
  const preferredRecord = records
    .flatMap(record => {
      const [priorityText, weightText, recordPortText, target] = record.split(/\s+/);
      return target && Number(recordPortText) === port
        ? [{ priority: Number(priorityText), weight: Number(weightText), target }]
        : [];
    })
    .toSorted((left, right) => left.priority - right.priority || right.weight - left.weight)[0];
  return !preferredRecord || preferredRecord.target === '.'
    ? null
    : preferredRecord.target.toLowerCase().replace(/\.$/, '') || null;
};

export const lookupMailServers = async (
  domain: string,
  fetchFn: FetchLike = fetch,
): Promise<MailAutoconfig | null> => {
  const queryRecords = async (name: string, type: 'MX' | 'SRV') => {
    const expectedType = type === 'MX' ? DNS_RECORD_TYPE_MX : DNS_RECORD_TYPE_SRV;
    const result = await queryDns(name, type, { fetchFn, timeoutMs: AUTOCONFIG_TIMEOUT_MS });
    if (result.status !== 'ok') return [];
    return result.answers.filter(answer => answer.type === expectedType).map(answer => answer.data);
  };

  const fetchClientConfig = async (
    url: string,
    source: 'provider' | 'ispdb',
    sourceDomain: string,
  ) => {
    try {
      const response = await fetchFn(url, { signal: AbortSignal.timeout(AUTOCONFIG_TIMEOUT_MS) });
      if (!response.ok) return null;
      const config = parseClientConfig(await response.text());
      const imapServer = usableServer(config.imap, IMAP_TLS_PORT);
      const smtpServer = usableServer(config.smtp, SMTP_TLS_PORT);
      const primaryServer = imapServer ?? smtpServer;
      return primaryServer
        ? buildMailAutoconfig(
            imapServer?.host ?? null,
            smtpServer?.host ?? null,
            usernameForm(primaryServer),
            source,
            sourceDomain,
          )
        : null;
    } catch {
      return null;
    }
  };

  const firstMatchingConfig = async (
    sourceDomain: string,
    candidates: readonly (readonly [string, 'provider' | 'ispdb'])[],
  ) => {
    for (const [url, source] of candidates) {
      const found = await fetchClientConfig(url, source, sourceDomain);
      if (found) return found;
    }
    return null;
  };

  const lookupViaMx = async () => {
    const primaryMx = (await queryRecords(domain, 'MX'))
      .flatMap(record => {
        const [priorityText, host] = record.split(/\s+/);
        return host && Number.isFinite(Number(priorityText))
          ? [{ priority: Number(priorityText), host }]
          : [];
      })
      .toSorted((left, right) => left.priority - right.priority)[0];
    if (!primaryMx) return null;
    for (const candidateDomain of mxDomains(primaryMx.host)) {
      const found = await firstMatchingConfig(
        candidateDomain,
        autoconfigCandidatesFor(candidateDomain),
      );
      if (found) return found;
    }
    return null;
  };

  const [providerSubdomain, providerWellKnown, ispdbCandidate] = autoconfigCandidatesFor(domain);
  const [providerConfig, ispdbConfig, mxConfig, imapsRecords, smtpsRecords] = await Promise.all([
    firstMatchingConfig(domain, [providerSubdomain, providerWellKnown]),
    fetchClientConfig(ispdbCandidate[0], ispdbCandidate[1], domain),
    lookupViaMx(),
    queryRecords(`_imaps._tcp.${domain}`, 'SRV'),
    queryRecords(`_submissions._tcp.${domain}`, 'SRV'),
  ]);
  return (
    providerConfig ??
    ispdbConfig ??
    mxConfig ??
    buildMailAutoconfig(
      srvTarget(imapsRecords, IMAP_TLS_PORT),
      srvTarget(smtpsRecords, SMTP_TLS_PORT),
      'address',
      'srv',
      domain,
    )
  );
};
