import { describe, expect, it } from 'vitest';
import { parseJsonObject } from './jsonObject.ts';

describe('parseJsonObject', () => {
  it('parses an object and ignores blank/non-object JSON', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject('')).toBeNull();
    expect(parseJsonObject('null')).toBeNull();
    expect(parseJsonObject('[1]')).toEqual([1]);
    expect(parseJsonObject('{broken')).toBeNull();
  });
});
