const FRAGMENT = Symbol('sql fragment');

/**
 * SQL text with the parameters its `?`s stand for. It is marked with a symbol, which nothing parsed
 * from JSON can carry, so a value from a request is always bound and never spliced in as text.
 */
export type SqlFragment = {
  readonly [FRAGMENT]: true;
  readonly text: string;
  readonly parameters: readonly unknown[];
};

const isFragment = (value: unknown): value is SqlFragment =>
  typeof value === 'object' && value !== null && FRAGMENT in value;

/** Text spliced into a statement as it is: for our own column lists and table names only. */
export const raw = (text: string): SqlFragment => ({ [FRAGMENT]: true, text, parameters: [] });

/** A statement, or a piece of one: an interpolated fragment is spliced in, any other value bound. */
export const sql = (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment => {
  let text = strings[0] ?? '';
  const parameters: unknown[] = [];
  values.forEach((value, index) => {
    if (isFragment(value)) {
      text += value.text;
      parameters.push(...value.parameters);
    } else {
      text += '?';
      parameters.push(value);
    }
    text += strings[index + 1] ?? '';
  });
  return { [FRAGMENT]: true, text, parameters };
};

/** The timestamp format of Better Auth's own tables; the vault's tables keep epoch milliseconds. */
export const isoUtc = (epochMs: number): string =>
  Temporal.Instant.fromEpochMilliseconds(epochMs).toString({ fractionalSecondDigits: 3 });

const prepare = (d1: D1Database, { text, parameters }: SqlFragment): D1PreparedStatement => {
  const statement = d1.prepare(text);
  return parameters.length > 0 ? statement.bind(...parameters) : statement;
};

type SqlTemplate = [strings: TemplateStringsArray, ...values: unknown[]];

/** D1 as tagged templates, one tag per shape of answer. Every query of our own goes through it. */
export const createQueryDb = (d1: D1Database) => {
  const prepareTemplate = (template: SqlTemplate) => prepare(d1, sql(...template));

  return {
    /** The first row, or `null`. */
    one: <Row>(...template: SqlTemplate): Promise<Row | null> =>
      prepareTemplate(template).first<Row>(),

    /** The first row's first column, or `null` where there is no row. */
    value: async <Value>(...template: SqlTemplate): Promise<Value | null> => {
      const row = await prepareTemplate(template).first<Record<string, Value>>();
      return Object.values(row ?? {})[0] ?? null;
    },

    /** Every row. */
    all: async <Row>(...template: SqlTemplate): Promise<Row[]> =>
      (await prepareTemplate(template).all<Row>()).results,

    /** Whether there is a row at all. */
    has: async (...template: SqlTemplate): Promise<boolean> =>
      (await prepareTemplate(template).first()) !== null,

    /** Runs a write and answers how many rows it changed. */
    run: async (...template: SqlTemplate): Promise<number> =>
      (await prepareTemplate(template).run()).meta.changes,

    /** Runs every statement in one transaction: all of them apply, or none does. */
    batch: <Row>(statements: readonly SqlFragment[]): Promise<D1Result<Row>[]> =>
      d1.batch<Row>(statements.map(statement => prepare(d1, statement))),
  };
};

export type QueryDb = ReturnType<typeof createQueryDb>;
