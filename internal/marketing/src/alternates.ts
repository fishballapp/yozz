export type AlternateLink = {
  readonly hreflang: string;
  /** Root-relative path (e.g. `'/zh-tw/guides'`) or absolute URL. */
  readonly href: string;
  /** Open Graph locale for this alternate (e.g. `'zh_TW'`), emitted as `og:locale:alternate` when distinct from `ogLocale`. */
  readonly ogLocale?: string;
};
