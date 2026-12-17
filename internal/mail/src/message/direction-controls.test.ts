import { describe, expect, it } from 'vitest';
import { withoutDirectionOverrides } from './direction-controls.ts';

describe('withoutDirectionOverrides', () => {
  it.each([
    ['LRE', '\u202A'],
    ['RLO', '\u202E'],
  ])('removes %s, even where it closes what it opened', (_name, control) => {
    expect(withoutDirectionOverrides(`a${control}b`)).toBe('ab');
  });

  it.each([
    ['LRM', '\u200E'],
    ['RLM', '\u200F'],
    ['ALM', '\u061C'],
  ])('keeps %s, which a Hebrew or Arabic string needs to set its punctuation', (_name, mark) => {
    expect(withoutDirectionOverrides(`שלום${mark} (תל אביב)`)).toBe(`שלום${mark} (תל אביב)`);
  });

  it.each([
    ['LRI', '\u2066'],
    ['PDI', '\u2069'],
  ])('removes %s, whether or not it has a partner', (_name, control) => {
    expect(withoutDirectionOverrides(`a${control}b`)).toBe('ab');
  });
});
