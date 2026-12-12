import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => vi.fn());
vi.mock('../src/nimi-host-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/nimi-host-client.js')>(),
  callDesignHost: host,
}));

afterEach(() => { vi.unstubAllEnvs(); });

it('binds a retried browser brief to one hosted run in the chosen conversation', async () => {
  const token = randomUUID();
  vi.stubEnv('OD_NIMI_WORKSPACE', '1');
  vi.stubEnv('OD_API_TOKEN', token);
  const { startServer } = await import('../src/server.js');
  host.mockResolvedValue({
    output: { type: 'text-generate', finishReason: 'stop', items: [{ type: 'text', text: 'The design is ready.' }] },
  });
  const started = await startServer({ host: '127.0.0.1', port: 0, returnServer: true }) as {
    url: string; server: Server; shutdown: () => Promise<void> | void;
  };
  const headers = { 'content-type': 'application/json', 'x-open-design-workspace': 'Bearer ' + token };
  const projectId = randomUUID();
  const projects = '/api/projects';
  const project = projects + '/' + projectId;
  const post = (path: string, data: object) => fetch(started.url + path, {
    method: 'POST', headers, body: JSON.stringify(data),
  });
  try {
    const created = await post(projects, { id: projectId, name: 'Invitation', metadata: { kind: 'prototype' }, skipDiscoveryBrief: true });
    expect(created.status).toBe(200);
    const first = await created.json() as { conversationId: string };
    const next = await post(project + '/conversations', { title: 'Review' });
    const { conversation } = await next.json() as { conversation: { id: string } };
    expect(conversation.id).not.toBe(first.conversationId);
    const brief = {
      projectId, conversationId: conversation.id, agentId: 'nimi', sessionMode: 'design',
      message: 'Review the invitation', currentPrompt: 'Review the invitation', clientRequestId: randomUUID(),
    };
    const submitted = await post('/api/runs', brief);
    expect(submitted.status).toBe(202);
    const run = await submitted.json() as { runId: string; conversationId: string };
    expect(run.conversationId).toBe(conversation.id);
    const retried = await post('/api/runs', brief);
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({ runId: run.runId, reused: true });
    await vi.waitFor(async () => {
      const result = await fetch(started.url + '/api/runs/' + run.runId, { headers });
      expect(await result.json()).toMatchObject({ status: 'succeeded' });
    }, { timeout: 8000 });
    expect(host.mock.calls.filter(([op]) => op === 'design.turn')).toHaveLength(1);
  } finally {
    await fetch(started.url + project, { method: 'DELETE', headers });
    await started.shutdown();
    await new Promise<void>(resolve => started.server.close(() => resolve()));
  }
}, 60000);
