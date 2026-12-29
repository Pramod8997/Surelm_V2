import { createHash } from 'node:crypto';

/**
 * Deterministically serializes a JSON-compatible value with recursively sorted object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 'null';
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalJsonStringify(item),
    );
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const propVal = record[key];
      if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(propVal)}`);
    }
    return `{${entries.join(',')}}`;
  }
  return 'null';
}

/**
 * Computes the SHA-256 digest of a canonically serialized JSON payload.
 */
export function canonicalPayloadSha256(payload: unknown): Buffer {
  return createHash('sha256').update(canonicalJsonStringify(payload), 'utf8').digest();
}
