import * as http from 'node:http';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { URL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TIMEOUT_MS } from '../src/design/finalize-design.js';
import * as nimiHost from '../src/nimi-host-client.js';
import { startServer } from '../src/server.js';

describe('POST /api/projects/:id/finalize/nimi — request-lifecycle abort', () => {
  let server: http.Server;
  let baseUrl: string;
  let projectDir: string;
  const PROJECT_ID = 'finalize-abort-fixture';

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;

    // Exercise real project, transcript and artifact resolution before cancellation.
    const dataDir = process.env.OD_DATA_DIR;
    if (!dataDir) throw new Error('OD_DATA_DIR is required for daemon route tests');
    const created = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: PROJECT_ID, name: 'Abort fixture' }),
    });
    expect(created.ok).toBe(true);
    projectDir = path.join(dataDir, 'projects', PROJECT_ID);
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, 'deck.html'), '<!doctype html><h1>Hi</h1>');
    await writeFile(
      path.join(projectDir, 'deck.html.artifact.json'),
      JSON.stringify({
        version: 1,
        kind: 'html',
        title: 'Deck',
        entry: 'deck.html',
        renderer: 'html',
        exports: ['html'],
        updatedAt: '2026-05-08T00:00:00.000Z',
      }),
    );
    const convResp = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Initial' }),
    });
    expect(convResp.ok).toBe(true);
    const convBody = (await convResp.json()) as { conversation: { id: string } };
    const message = await fetch(
      `${baseUrl}/api/projects/${PROJECT_ID}/conversations/${convBody.conversation.id}/messages/seed-msg`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'user',
          createdAt: 1,
          updatedAt: 1,
          content: 'hello',
        }),
      },
    );
    expect(message.ok).toBe(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports an expired Nimi turn as unavailable and releases the project lock', async () => {
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === DEFAULT_TIMEOUT_MS ? deadline.signal : timeout(ms));
    const generate = vi.spyOn(nimiHost, 'generateWorkspaceText').mockImplementation(async (_system, _user, signal) => {
      deadline.abort(new DOMException('Timed out', 'TimeoutError'));
      expect(signal.aborted).toBe(true);
      // The host client cancels the IPC request and rejects with this error.
      throw new Error('Design task canceled');
    });
    const response = await fetch(`${baseUrl}/api/projects/${PROJECT_ID}/finalize/nimi`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE' } });
    const files = await readdir(projectDir);
    expect(files).not.toContain('DESIGN.md');
    expect(files).not.toContain('.finalize.lock');
  });

  it('cancels the pending Nimi turn and discards a late result when the client disconnects', async () => {
    // A raw HTTP request lets the client close the socket while the server is
    // awaiting the host, after the request body has been completely received.
    const url = new URL(`${baseUrl}/api/projects/${PROJECT_ID}/finalize/nimi`);
    const clientReq = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const hostStarted = new Promise<AbortSignal>((resolve, reject) => {
      clientReq.once('error', reject);
      clientReq.once('response', response => {
        response.resume();
        reject(new Error(`Finalize returned HTTP ${response.statusCode} before reaching Nimi`));
      });
      vi.spyOn(nimiHost, 'generateWorkspaceText').mockImplementation((_system, _user, signal) => {
        resolve(signal);
        // Simulate a successful result racing the cancellation. The pipeline
        // must recheck the signal before it commits the file.
        return new Promise<string>(resolveText => {
          signal.addEventListener('abort', () => resolveText('# DESIGN.md\nlate result\n'), { once: true });
        });
      });
    });

    try {
      clientReq.end('{}');
      const signal = await hostStarted;
      expect(signal.aborted).toBe(false);
      expect(await readdir(projectDir)).toContain('.finalize.lock');

      clientReq.destroy();
      await vi.waitFor(async () => {
        expect(signal.aborted).toBe(true);
        expect(await readdir(projectDir)).not.toContain('.finalize.lock');
      });
      expect(signal.reason).toMatchObject({ name: 'AbortError' });
      const entries = await readdir(projectDir);
      expect(entries).not.toContain('DESIGN.md');
      expect(entries.filter(name => name.startsWith('DESIGN.md.tmp.'))).toEqual([]);
    } finally {
      clientReq.destroy();
    }
  });
});
