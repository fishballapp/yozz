import { PASSKEY_NAME_MAX_LENGTH } from '@yozz.app/vault-contract/constants';

type Brand = { readonly brand: string };
type UaData = { readonly platform?: string; readonly brands?: readonly Brand[] };
export type NameEnvironment = { readonly userAgent: string; readonly userAgentData?: UaData };

const ALIAS: Record<string, string> = {
  'Google Chrome': 'Chrome',
  'Microsoft Edge': 'Edge',
  macOS: 'Mac',
  'Chrome OS': 'ChromeOS',
};
const KEEP = new Set(['Opera', 'Brave', 'Vivaldi', 'Windows', 'Android', 'Linux']);
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Macintosh|Mac OS X/, 'Mac'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

const mapName = (s?: string) =>
  s === undefined ? undefined : (ALIAS[s] ?? (KEEP.has(s) ? s : undefined));
const match = (rules: readonly (readonly [RegExp, string])[], ua: string) =>
  rules.find(([re]) => re.test(ua))?.[1];

export const automaticPasskeyName = ({
  userAgent,
  userAgentData,
}: NameEnvironment = navigator): string => {
  const browser =
    userAgentData?.brands?.map(b => mapName(b.brand)).find(Boolean) ?? match(BROWSERS, userAgent);
  const system = mapName(userAgentData?.platform) ?? match(SYSTEMS, userAgent);
  return browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'Passkey');
};

export const normalizePasskeyName = (typed: string): string =>
  typed.trim().slice(0, PASSKEY_NAME_MAX_LENGTH).trim();
