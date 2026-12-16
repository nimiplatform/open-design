import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startServer } from '../../src/server.js';

// A retired catalogue must not make any upstream request, including
// requests based on a caller-supplied URL.
describe('aihubmix catalogue route SSRF guard', () => {
  let server: http.Server | null = null;
  let shutdown: (() => Promise<void> | void) | undefined;
  const realFetch = globalThis.fetch;

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.resolve(shutdown?.());
    shutdown = undefined;
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
  });

  async function start(): Promise<string> {
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
      shutdown?: () => Promise<void> | void;
    };
    server = started.server;
    shutdown = started.shutdown;
    return started.url;
  }

  it('returns not found for the retired route and makes no outbound request', async () => {
    const daemonUrl = await start();

    // Stub global fetch: pass our own daemon HTTP call through, but capture any
    // outbound upstream request the route makes so we can assert its target.
    const upstreamUrls: string[] = [];
    vi.stubGlobal('fetch', (input: any, init?: any) => {
      const u = String(typeof input === 'string' ? input : input?.url ?? input);
      if (u.startsWith(daemonUrl)) return realFetch(input, init);
      upstreamUrls.push(u);
      return Promise.resolve(
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const resp = await realFetch(
      `${daemonUrl}/api/media/providers/aihubmix/models?type=image_generation&baseUrl=${encodeURIComponent(
        'http://169.254.169.254/',
      )}`,
    );
    expect(resp.status).toBe(404);
    expect(upstreamUrls).toHaveLength(0);
  });

  it('rejects a cross-origin request and issues no upstream fetch', async () => {
    const daemonUrl = await start();

    const upstreamUrls: string[] = [];
    vi.stubGlobal('fetch', (input: any, init?: any) => {
      const u = String(typeof input === 'string' ? input : input?.url ?? input);
      if (u.startsWith(daemonUrl)) return realFetch(input, init);
      upstreamUrls.push(u);
      return Promise.resolve(
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });

    const resp = await realFetch(
      `${daemonUrl}/api/media/providers/aihubmix/models?type=image_generation`,
      { headers: { Origin: 'http://evil.example:1234' } },
    );
    expect(resp.status).toBe(403);
    expect(upstreamUrls).toHaveLength(0);
  });
});
