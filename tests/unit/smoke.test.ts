import { API_LIMITS, BKT_PARAMS } from '@learntrace/shared';
import { describe, expect, it } from 'vitest';
import { POOL_LIMITS, parseServerConfig } from '../../apps/server/src/config/env.js';

const VALID_HEX_64 = 'a'.repeat(64);
const VALID_DB_URL = 'postgres://learntrace_app:test_pw@127.0.0.1:5432/learntrace';

describe('Milestone 0 unit smoke checks', () => {
  it('exposes exact V2 BKT parameters and API payload limits', () => {
    expect(BKT_PARAMS.p0).toBe(0.5);
    expect(BKT_PARAMS.G).toBe(0.25);
    expect(BKT_PARAMS.S).toBe(0.1);
    expect(BKT_PARAMS.T).toBe(0.1);
    expect(BKT_PARAMS.R).toBe(0.99);
    expect(BKT_PARAMS.difficultyWeights).toEqual({
      basic: 1.0,
      intermediate: 0.75,
      advanced: 0.5,
    });
    expect(API_LIMITS.maxEventBodyBytes).toBe(65536);
  });

  it('parses valid local_demo config and provides partitioned DB pool limits', () => {
    const config = parseServerConfig({
      APP_ENV: 'local_demo',
      HOST: '127.0.0.1',
      PORT: '8443',
      DATABASE_URL: VALID_DB_URL,
      DEMO_TOTP_ENCRYPTION_KEY: VALID_HEX_64,
    });

    expect(config.appEnv).toBe('local_demo');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(8443);
    expect(config.pools).toEqual(POOL_LIMITS);
    expect(config.pools).toEqual({
      academicWritesMax: 8,
      interactiveReadsMax: 8,
      workerMax: 4,
      workerConcurrency: 2,
    });
  });

  it('fails fast on invalid APP_ENV, DATABASE_URL, or PORT', () => {
    expect(() =>
      parseServerConfig({
        DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/Invalid server configuration/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'production',
        DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/Invalid server configuration/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'test',
        DATABASE_URL: 'mysql://localhost/db',
      }),
    ).toThrow(/DATABASE_URL/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'test',
        PORT: '70000',
        DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/PORT/);
  });

  it('fails fast when local_demo is missing DEMO_TOTP_ENCRYPTION_KEY or has invalid key length', () => {
    expect(() =>
      parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: '127.0.0.1',
        DATABASE_URL: VALID_DB_URL,
      }),
    ).toThrow(/DEMO_TOTP_ENCRYPTION_KEY/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: '127.0.0.1',
        DATABASE_URL: VALID_DB_URL,
        DEMO_TOTP_ENCRYPTION_KEY: 'abcd',
      }),
    ).toThrow(/64-character hex/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: '127.0.0.1',
        DATABASE_URL: VALID_DB_URL,
        DEMO_TOTP_ENCRYPTION_KEY: 'a'.repeat(63),
      }),
    ).toThrow(/64-character hex/);

    expect(() =>
      parseServerConfig({
        APP_ENV: 'local_demo',
        HOST: '127.0.0.1',
        DATABASE_URL: VALID_DB_URL,
        DEMO_TOTP_ENCRYPTION_KEY: 'z'.repeat(64),
      }),
    ).toThrow(/64-character hex/);
  });
});
