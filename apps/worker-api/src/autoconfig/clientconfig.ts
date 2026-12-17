import type { MailServer } from '@yozz.app/vault-contract/autoconfig';

export type ClientConfigServer = {
  readonly host: string;
  readonly port: number;
  readonly socketType: string;
  readonly username: string | null;
};

export type ClientConfig = Record<'imap' | 'smtp', readonly ClientConfigServer[]>;

const readTagText = (blockXml: string, tagName: string): string | null =>
  new RegExp(`<${tagName}>\\s*([^<]*?)\\s*</${tagName}>`).exec(blockXml)?.[1] || null;

const parseServerElements = (
  xml: string,
  elementName: string,
  serverType: string,
): readonly ClientConfigServer[] =>
  [
    ...xml.matchAll(
      new RegExp(
        `<${elementName}\\b[^>]*\\btype="${serverType}"[^>]*>([\\s\\S]*?)</${elementName}>`,
        'g',
      ),
    ),
  ].flatMap(([, blockXml = '']) => {
    const host = readTagText(blockXml, 'hostname');
    const port = Number(readTagText(blockXml, 'port'));
    if (!host || !Number.isInteger(port)) return [];
    const socketType = readTagText(blockXml, 'socketType') ?? '';
    const username = readTagText(blockXml, 'username');
    return [{ host: host.toLowerCase(), port, socketType, username }];
  });

export const parseClientConfig = (xml: string): ClientConfig => {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
  return {
    imap: parseServerElements(withoutComments, 'incomingServer', 'imap'),
    smtp: parseServerElements(withoutComments, 'outgoingServer', 'smtp'),
  };
};

export const usableServer = (
  servers: readonly ClientConfigServer[],
  port: MailServer['port'],
): ClientConfigServer | null =>
  servers.find(server => server.socketType === 'SSL' && server.port === port) ?? null;

export const usernameForm = (server: ClientConfigServer): 'address' | 'localpart' =>
  server.username === '%EMAILLOCALPART%' ? 'localpart' : 'address';
