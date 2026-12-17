/** A recipient field is free text: commas, semicolons and whitespace all separate. */
export const addressList = (value: string): readonly string[] =>
  value.split(/[,;\s]+/).filter(Boolean);
