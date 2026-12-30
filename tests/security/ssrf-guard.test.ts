import { describe, expect, it } from 'vitest';
import {
  SsrfBlockedError,
  assertSafeOutboundUrl,
  safeFetchWithNoRedirects,
} from '../../apps/server/src/modules/ai_advisory/outbound-guard.js';

describe('Test 73: SSRF private/metadata IP & redirect block', () => {
  const allowedHosts = new Set(['api.openai.com', 'idp.example.edu']);

  it('hard-blocks metadata, loopback, private IPv4/IPv6, and non-allowlisted hosts', () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/admin',
      'https://10.0.0.1/internal',
      'https://172.16.0.5/internal',
      'https://192.168.1.10/internal',
      'https://[::1]/admin',
      'https://[::ffff:127.0.0.1]/admin',
      'https://[fe80::1]/meta',
      'https://localhost/admin',
      'https://evil.example.com/v1/chat',
      'http://api.openai.com/v1/chat',
    ];

    for (const url of blockedUrls) {
      expect(() => assertSafeOutboundUrl(url, allowedHosts)).toThrow(SsrfBlockedError);
    }

    const safe = assertSafeOutboundUrl('https://api.openai.com/v1/responses', allowedHosts);
    expect(safe.hostname).toBe('api.openai.com');
  });

  it('blocks DNS rebinding/private resolution and 302 redirects to loopback', async () => {
    await expect(
      safeFetchWithNoRedirects('https://api.openai.com/v1/responses', allowedHosts, {
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      safeFetchWithNoRedirects('https://api.openai.com/v1/responses', allowedHosts, {
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      safeFetchWithNoRedirects('https://api.openai.com/v1/responses', allowedHosts, {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8443/healthz' },
          }),
      }),
    ).rejects.toThrow(SsrfBlockedError);

    const okResponse = await safeFetchWithNoRedirects(
      'https://api.openai.com/v1/responses',
      allowedHosts,
      {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
    );
    expect(okResponse.status).toBe(200);
  });
});
