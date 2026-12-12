import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { REMOTE_TUNNEL_STREAM_KIND, matchTunnelRoute } from '@nimiplatform/kit/shell/electron/main';
import {
  OPEN_DESIGN_MANIFEST_TUNNEL_ROUTES,
  OPEN_DESIGN_TUNNEL_ROUTES,
  createOpenDesignTunnelForwarder,
  isPersonalOpenDesignProject,
} from '../src/nimi-tunnel.js';

function rawHttpRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  const target = new URL(baseUrl);
  const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf !== undefined && !('content-length' in headers)) {
      headers['content-length'] = String(bodyBuf.byteLength);
    }
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method: options.method ?? 'GET',
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf !== undefined) req.end(bodyBuf);
    else req.end();
  });
}

describe('OpenDesign pc-app-tunnel allowlist & auth forwarder', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('cancels the pending permission check when the remote workspace closes', async () => {
    const checking = Promise.withResolvers<http.ServerResponse>();
    const requests: string[] = [];
    const upstream = http.createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      checking.resolve(res);
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>(resolve => {
      upstream.close(() => resolve());
      upstream.closeAllConnections();
    }));
    const addr = upstream.address();
    if (!addr || typeof addr === 'string') throw new Error('upstream bind failed');
    const forwarder = await createOpenDesignTunnelForwarder({
      targetOrigin: 'http://127.0.0.1:' + addr.port, token: 'test-session',
    });
    closers.push(forwarder.close);
    const pending = rawHttpRequest(forwarder.baseUrl, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'personal', message: 'Draw an invitation' }),
    }).catch(() => null);
    const catalog = await checking.promise;
    await forwarder.close();
    await pending;
    await vi.waitFor(() => expect(catalog.destroyed).toBe(true));
    expect(requests).toEqual(['GET /api/projects']);
  });

  it('stays 1:1 synchronized with nimi.app.yaml remote_access.routes', () => {
    const manifestPath = path.resolve(import.meta.dirname, '../../../nimi.app.yaml');
    const manifest = parseYaml(readFileSync(manifestPath, 'utf8')) as {
      remote_access?: { mode?: string; routes?: Array<{ path: string; methods?: string[]; kind?: string }> };
    };
    expect(manifest.remote_access?.mode).toBe('pc-app-tunnel');
    expect(manifest.remote_access?.routes).toEqual(OPEN_DESIGN_MANIFEST_TUNNEL_ROUTES);
  });

  it('classifies only unbound managed projects as personal', () => {
    expect(isPersonalOpenDesignProject({ id: 'personal-1', name: 'Poster' })).toBe(true);
    expect(isPersonalOpenDesignProject({ id: 'personal-2', workspaceId: null, metadata: { baseDir: null } })).toBe(true);
    expect(isPersonalOpenDesignProject({ id: 'imported-1', metadata: { baseDir: '/Users/alice/Documents' } })).toBe(false);
    expect(isPersonalOpenDesignProject({ id: 'personal-3', metadata: { linkedDirs: [] } })).toBe(true);
    expect(isPersonalOpenDesignProject({ id: 'team-1', workspaceId: 'ws-team-42' })).toBe(false);
    expect(isPersonalOpenDesignProject({ id: '', metadata: {} })).toBe(false);
  });

  it('blocks privileged admin/mcp/tools/terminal/system routes', () => {
    const blocked = [
      ['GET', '/api/mcp/servers'],
      ['POST', '/api/tools/run'],
      ['GET', '/api/system/settings'],
      ['GET', '/api/admin/users'],
      ['POST', '/api/terminal/spawn'],
      ['GET', '/api/v1/models'],
      ['DELETE', '/api/projects'],
      ['GET', '/api/projects/p1/raw/../secret.txt'],
      ['GET', '/api/projects/p1/raw/index.html'],
      ['GET', '/api/projects/p1/raw/assets/poster.html'],
    ] as const;
    for (const [method, route] of blocked) {
      expect(matchTunnelRoute(OPEN_DESIGN_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, method, route)).toBe(false);
    }
    expect(matchTunnelRoute(OPEN_DESIGN_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, 'GET', '/api/projects')).toBe(true);
    expect(matchTunnelRoute(OPEN_DESIGN_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, 'GET', '/api/projects/p1/raw?path=index.html')).toBe(true);
    expect(matchTunnelRoute(OPEN_DESIGN_TUNNEL_ROUTES, REMOTE_TUNNEL_STREAM_KIND.HTTP, 'GET', '/api/projects/p1/raw?path=a%2Fb%2Fc%2Fd%2Fe%2Fposter.html')).toBe(true);
  });

  it('injects workspace token header and rejects browser CSRF and workspace spoofing headers', async () => {
    let seenAuth = '';
    const upstream = http.createServer((req, res) => {
      seenAuth = String(req.headers['x-open-design-workspace'] ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const addr = upstream.address();
    if (!addr || typeof addr === 'string') throw new Error('upstream bind failed');
    closers.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

    const forwarder = await createOpenDesignTunnelForwarder({
      targetOrigin: `http://127.0.0.1:${addr.port}`,
      token: 'secret-session-token',
    });
    closers.push(forwarder.close);

    const okRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects');
    expect(okRes.status).toBe(200);
    expect(seenAuth).toBe('Bearer secret-session-token');

    const originRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      headers: { Origin: 'https://evil.example' },
    });
    expect(originRes.status).toBe(403);

    const secFetchRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      headers: { 'Sec-Fetch-Mode': 'cors' },
    });
    expect(secFetchRes.status).toBe(403);

    const spoofWorkspaceRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      headers: { 'X-Od-Workspace-Id': 'team-ws-1' },
    });
    expect(spoofWorkspaceRes.status).toBe(403);

    const forbiddenRes = await rawHttpRequest(forwarder.baseUrl, '/api/mcp/servers');
    expect(forbiddenRes.status).toBe(403);
  });

  it('enforces server-side personal workspace guard and rejects imported OS directory and team projects with 403', async () => {
    const upstreamHits: string[] = [];
    const mockProjects = [
      { id: 'personal-1', name: 'Personal Poster', workspaceId: null, metadata: { kind: 'prototype' } },
      { id: 'imported-os-dir', name: 'Imported Host Folder', workspaceId: null, metadata: { baseDir: 'C:\\Users\\alice\\Secrets' } },
      { id: 'linked', name: 'Local references', metadata: { linkedDirs: ['/projects/references'] } },
      { id: 'team-proj-1', name: 'Team Project', workspaceId: 'ws-team-1', metadata: { kind: 'prototype' } },
    ];
    const mockRuns: Record<string, { id: string; projectId: string; status: string }> = {
      'run-personal': { id: 'run-personal', projectId: 'personal-1', status: 'running' },
      'run-imported': { id: 'run-imported', projectId: 'imported-os-dir', status: 'running' },
      'run-team': { id: 'run-team', projectId: 'team-proj-1', status: 'running' },
    };

    const createdBodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      const key = `${req.method} ${req.url}`;
      upstreamHits.push(key);

      if (req.method === 'GET' && req.url === '/api/projects') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ projects: mockProjects }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/projects') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          createdBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ project: { id: 'created-1', name: 'New Personal' } }));
        });
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/projects/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ files: [{ name: 'index.html', size: 12, mtime: 1, mime: 'text/html' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/runs') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ runId: 'run-personal' }));
        return;
      }
      const runMatch = /^\/api\/runs\/([^/]+)$/.exec(req.url ?? '');
      if (req.method === 'GET' && runMatch) {
        const record = mockRuns[runMatch[1]!];
        if (!record) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(record));
        return;
      }
      if (req.method === 'POST' && /^\/api\/runs\/[^/]+\/cancel$/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const addr = upstream.address();
    if (!addr || typeof addr === 'string') throw new Error('upstream bind failed');
    closers.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

    const forwarder = await createOpenDesignTunnelForwarder({
      targetOrigin: `http://127.0.0.1:${addr.port}`,
      token: 'secret-session-token',
    });
    closers.push(forwarder.close);

    // 1. GET /api/projects filters out imported OS dir & team projects server-side
    const listRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects');
    expect(listRes.status).toBe(200);
    expect(JSON.parse(listRes.body)).toEqual({ projects: [{ id: 'personal-1', name: 'Personal Poster' }] });

    // 2. Direct tunnel requests to imported OS dir or team project are rejected 403
    for (const badId of ['imported-os-dir', 'linked', 'team-proj-1', 'nonexistent-proj']) {
      for (const suffix of ['/files', '/raw?path=secret.txt', '/raw?path=sub%2Fsecret.txt', '/conversations', '/events']) {
        const res = await rawHttpRequest(forwarder.baseUrl, `/api/projects/${badId}${suffix}`);
        expect(res.status, `expected 403 for /api/projects/${badId}${suffix}`).toBe(403);
      }
    }
    expect(upstreamHits.some((hit) => hit.includes('imported-os-dir') || hit.includes('team-proj-1'))).toBe(false);

    // 3. Personal project endpoints succeed (including arbitrary nested depth via ?path=)
    const okFiles = await rawHttpRequest(forwarder.baseUrl, '/api/projects/personal-1/files');
    expect(okFiles.status).toBe(200);
    const okRaw = await rawHttpRequest(forwarder.baseUrl, '/api/projects/personal-1/raw?path=a%2Fb%2Fc%2Fd%2Findex.html');
    expect(okRaw.status).toBe(200);

    // 4. POST /api/runs rejects imported OS dir and team project with 403 without reaching upstream
    const badRunImported = await rawHttpRequest(forwarder.baseUrl, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'imported-os-dir', message: 'read host secrets' }),
    });
    expect(badRunImported.status).toBe(403);

    const linked = await rawHttpRequest(forwarder.baseUrl, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'linked', message: 'design a poster' }),
    });
    expect(linked.status).toBe(403);

    const badRunTeam = await rawHttpRequest(forwarder.baseUrl, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'team-proj-1', message: 'access team project' }),
    });
    expect(badRunTeam.status).toBe(403);

    for (const smuggledRunBody of [
      { projectId: 'personal-1', message: 'smuggle', appliedPluginSnapshotId: 'snap-team-1' },
      { projectId: 'personal-1', message: 'smuggle', pluginSource: 'workspace:ws-team-1' },
      { projectId: 'personal-1', message: 'smuggle', exampleReference: { id: 'ex-1' } },
    ]) {
      const badRunSmuggle = await rawHttpRequest(forwarder.baseUrl, '/api/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(smuggledRunBody),
      });
      expect(badRunSmuggle.status).toBe(403);
    }
    expect(upstreamHits.includes('POST /api/runs')).toBe(false);

    const okRunCreate = await rawHttpRequest(forwarder.baseUrl, '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'personal-1', message: 'design poster' }),
    });
    expect(okRunCreate.status).toBe(200);

    // 5. GET /api/runs/:id and POST /api/runs/:id/cancel reject runs belonging to imported/team projects
    expect((await rawHttpRequest(forwarder.baseUrl, '/api/runs/run-imported')).status).toBe(403);
    expect((await rawHttpRequest(forwarder.baseUrl, '/api/runs/run-team')).status).toBe(403);
    expect((await rawHttpRequest(forwarder.baseUrl, '/api/runs/run-personal')).status).toBe(200);

    const badCancel = await rawHttpRequest(forwarder.baseUrl, '/api/runs/run-imported/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ origin: 'user_stop' }),
    });
    expect(badCancel.status).toBe(403);
    expect(upstreamHits.includes('POST /api/runs/run-imported/cancel')).toBe(false);

    const okCancel = await rawHttpRequest(forwarder.baseUrl, '/api/runs/run-personal/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ origin: 'user_stop' }),
    });
    expect(okCancel.status).toBe(200);

    // 6. POST /api/projects rejects baseDir/linkedDirs/workspaceId/projectLocationId injection
    const badCreateBaseDir = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p2', name: 'Evil', metadata: { baseDir: 'C:\\Windows' } }),
    });
    expect(badCreateBaseDir.status).toBe(403);

    const badCreateLinked = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p3', name: 'Evil', metadata: { linkedDirs: ['C:\\Users'] } }),
    });
    expect(badCreateLinked.status).toBe(403);

    for (const forbiddenBody of [
      { id: 'p4', name: 'TeamSkill', skillCatalogScope: { kind: 'workspace', workspaceId: 'ws-team-1' } },
      { id: 'p5', name: 'TeamDS', designSystemCatalogScope: { kind: 'workspace', workspaceId: 'ws-team-1' } },
      { id: 'p6', name: 'TeamPlugin', pluginSource: 'workspace:ws-team-1' },
      { id: 'p7', name: 'ExampleRef', exampleReference: { id: 'ex-1', source: 'team' } },
      { id: 'p8', name: 'PluginSnap', appliedPluginSnapshotId: 'snap-1' },
      { id: 'p9', name: 'TemplateMeta', metadata: { templateId: 'tpl-1' } },
      { id: 'p10', name: 'TemplateKind', metadata: { kind: 'template' } },
      { id: 'p11', name: 'WorkspaceInject', workspaceId: 'ws-team-1' },
      { id: 'p12', name: 'LocationInject', projectLocationId: 'custom-loc' },
    ]) {
      const badScopeRes = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(forbiddenBody),
      });
      expect(badScopeRes.status).toBe(403);
    }

    const okCreate = await rawHttpRequest(forwarder.baseUrl, '/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'created-1', name: 'New Personal', metadata: { kind: 'prototype' } }),
    });
    expect(okCreate.status).toBe(200);
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]?.projectLocationId).toBe('default');
  });
});
