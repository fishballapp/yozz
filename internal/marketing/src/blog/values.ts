/**
 * Fills each `{name}` in a piece of article text from `values`, so a number that comes from code
 * never sits in a content file as a literal. A name not in `values` throws, failing the build.
 */
export const fillValues = (text: string, values: Record<string, number | string>): string =>
  text.replace(/\{(\w+)\}/g, (_, name: string) => {
    if (!Object.hasOwn(values, name)) {
      throw new Error(`"${text}" names {${name}}, which is unknown`);
    }
    const value = values[name];
    if (value === undefined) throw new Error(`"${text}" names {${name}}, which is unknown`);
    return String(value);
  });
