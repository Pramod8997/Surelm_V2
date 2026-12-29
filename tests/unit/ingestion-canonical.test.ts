import { describe, expect, it } from 'vitest';
import {
  canonicalJsonStringify,
  canonicalPayloadSha256,
} from '../../apps/server/src/modules/ingestion/canonical.js';

describe('Milestone 2 Feature 1: Canonical JSON SHA-256 hashing', () => {
  it('produces identical canonical JSON and SHA-256 regardless of object key order', () => {
    const a = {
      z: 1,
      a: 2,
      nested: {
        c: 3,
        b: [true, { y: 'yes', x: 'no' }, null],
      },
    };
    const b = {
      nested: {
        b: [true, { x: 'no', y: 'yes' }, null],
        c: 3,
      },
      a: 2,
      z: 1,
    };

    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
    expect(canonicalPayloadSha256(a).equals(canonicalPayloadSha256(b))).toBe(true);
  });

  it('preserves array element order and detects value differences', () => {
    const arr1 = { items: [1, 2, 3], flag: true };
    const arr2 = { flag: true, items: [1, 3, 2] };
    const valDiff = { items: [1, 2, 3], flag: false };

    expect(canonicalPayloadSha256(arr1).equals(canonicalPayloadSha256(arr2))).toBe(false);
    expect(canonicalPayloadSha256(arr1).equals(canonicalPayloadSha256(valDiff))).toBe(false);
  });

  it('normalizes -0 to 0 and drops undefined object properties', () => {
    const withNegZeroAndUndef = { a: -0, b: undefined, c: 'ok' };
    const clean = { c: 'ok', a: 0 };

    expect(canonicalJsonStringify(withNegZeroAndUndef)).toBe('{"a":0,"c":"ok"}');
    expect(canonicalPayloadSha256(withNegZeroAndUndef).equals(canonicalPayloadSha256(clean))).toBe(
      true,
    );
  });
});
