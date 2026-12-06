import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDatabase } from '../infrastructure/database/sqlite.js';
import { isAllowedCorsOrigin, parseConfiguredOrigins } from './cors-origin.js';

const PRODUCTION_ORIGIN = 'https://factory-traffic-bay-interlock.vercel.app';
const PREVIEW_ORIGIN = 'https://factory-traffic-bay-interlock-105rwcris-tausifahamed.vercel.app';

describe('isAllowedCorsOrigin', () => {
  it('allows the exact production origin when configured', () => {
    expect(isAllowedCorsOrigin(PRODUCTION_ORIGIN, [PRODUCTION_ORIGIN])).toBe(true);
  });

  it('allows a valid project preview origin', () => {
    expect(isAllowedCorsOrigin(PREVIEW_ORIGIN, [PRODUCTION_ORIGIN])).toBe(true);
    expect(isAllowedCorsOrigin(PREVIEW_ORIGIN, [])).toBe(true);
  });

  it('rejects unrelated Vercel origins', () => {
    expect(isAllowedCorsOrigin('https://some-other-app.vercel.app', [PRODUCTION_ORIGIN])).toBe(false);
    expect(isAllowedCorsOrigin('https://factory-traffic-bay-interlock-abc123-otheruser.vercel.app', [PRODUCTION_ORIGIN])).toBe(false);
    expect(isAllowedCorsOrigin('https://other-project-105rwcris-tausifahamed.vercel.app', [PRODUCTION_ORIGIN])).toBe(false);
  });

  it('rejects unknown external origins and look-alikes', () => {
    expect(isAllowedCorsOrigin('https://evil.example.com', [PRODUCTION_ORIGIN])).toBe(false);
    expect(isAllowedCorsOrigin('http://factory-traffic-bay-interlock-105rwcris-tausifahamed.vercel.app', [PRODUCTION_ORIGIN])).toBe(false);
    expect(isAllowedCorsOrigin(`${PREVIEW_ORIGIN}.evil.com`, [PRODUCTION_ORIGIN])).toBe(false);
    expect(isAllowedCorsOrigin('https://factory-traffic-bay-interlock-tausifahamed.vercel.app', [PRODUCTION_ORIGIN])).toBe(false);
  });

  it('allows requests without an Origin header (previous behavior)', () => {
    expect(isAllowedCorsOrigin(undefined, [PRODUCTION_ORIGIN])).toBe(true);
    expect(isAllowedCorsOrigin(null, [PRODUCTION_ORIGIN])).toBe(true);
    expect(isAllowedCorsOrigin('', [PRODUCTION_ORIGIN])).toBe(true);
  });

  it('keeps backward compatibility with a single configured origin', () => {
    expect(parseConfiguredOrigins('http://localhost:5173')).toEqual(['http://localhost:5173']);
    expect(isAllowedCorsOrigin('http://localhost:5173', parseConfiguredOrigins('http://localhost:5173'))).toBe(true);
    expect(isAllowedCorsOrigin('http://localhost:3000', parseConfiguredOrigins('http://localhost:5173'))).toBe(false);
  });

  it('parses comma-separated configured origins', () => {
    expect(parseConfiguredOrigins(' https://a.example.com , https://b.example.com ')).toEqual([
      'https://a.example.com',
      'https://b.example.com',
    ]);
  });
});

describe('CORS middleware (integration)', () => {
  const servers: Array<{ server: import('node:http').Server; db: ReturnType<typeof openDatabase> }> = [];

  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.server.close(() => resolve()));
      s.db.close();
    }
  });

  async function startTestApp() {
    const db = openDatabase({ filename: ':memory:' });
    const built = createApp({ db });
    const server = built.app.listen(0);
    await new Promise<void>((resolve) => server.on('listening', () => resolve()));
    servers.push({ server, db });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    return `http://127.0.0.1:${addr.port}`;
  }

  it('reflects allowed origins and omits ACAO for rejected origins', async () => {
    const base = await startTestApp();

    const preview = await fetch(`${base}/api/health`, { headers: { Origin: PREVIEW_ORIGIN } });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('access-control-allow-origin')).toBe(PREVIEW_ORIGIN);

    const evil = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example.com' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();

    const noOrigin = await fetch(`${base}/api/health`);
    expect(noOrigin.status).toBe(200);
  });

  it('answers preflight for preview origins and carries CORS on the SSE stream', async () => {
    const base = await startTestApp();

    const preflight = await fetch(`${base}/api/junctions`, {
      method: 'OPTIONS',
      headers: {
        Origin: PREVIEW_ORIGIN,
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBe(PREVIEW_ORIGIN);

    const controller = new AbortController();
    try {
      const sseRes = await fetch(`${base}/api/events/stream`, {
        headers: { Origin: PREVIEW_ORIGIN },
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('access-control-allow-origin')).toBe(PREVIEW_ORIGIN);
    } finally {
      controller.abort();
    }
  });
});
