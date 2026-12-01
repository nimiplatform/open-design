import { randomUUID } from 'node:crypto';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import type { NimiIntegrationProviderCall } from '@nimiplatform/sdk/app';
import { DESIGN_CHUNK_BYTES, DESIGN_OPERATIONS as op, OPEN_DESIGN_INTEGRATION } from '@open-design/contracts';

const id = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' };
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
const object = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const operations = [
  [op.projects, 'Browse personal design projects', {}, 'read'],
  [op.create, 'Create a design project', { name: text(128) }, 'write'],
  [op.messages, 'Read a project design conversation', { project: id }, 'read'],
  [op.files, 'List project files', { project: id }, 'read'],
  [op.read, 'Read a project file', { project: id, file: text(1024), offset: { type: 'integer', minimum: 0 }, version: text(64) }, 'read'],
  [op.submit, 'Start a design conversation', { project: id, prompt: text(16384) }, 'write'],
  [op.status, 'Read design run status', { project: id, run: id }, 'read'],
  [op.stop, 'Stop a design run', { project: id, run: id }, 'write'],
] as const;
type Workspace = { apiUrl?: URL; token: string };

export async function provideOpenDesign(services: NimiElectronAppBusinessServices, workspace: Workspace, signal: AbortSignal) {
  const integration = services.integration;
  const { targetRef } = await integration.registerProvider({
    integrationId: OPEN_DESIGN_INTEGRATION, displayName: 'OpenDesign on this PC',
    skill: 'Browse personal design projects on this PC, create and revise work, preview files and download them.',
    operations: operations.map(([name, displayName, fields, effect]) => ({
      name, displayName, description: displayName, inputSchemaJson: JSON.stringify(object(fields)),
      outputSchemaJson: JSON.stringify({ type: 'object' }), effect, supportsCancel: false, retryPolicy: 'none',
    })),
  });
  const stop = () => { void integration.unregisterProvider({ targetRef }).catch(() => undefined); };
  if (signal.aborted) { stop(); return; }
  signal.addEventListener('abort', stop, { once: true });
  async function request(route: string, body?: object, extra: Record<string, string> = {}) {
    if (!workspace.apiUrl) throw new Error('WORKSPACE_UNAVAILABLE');
    const response = await fetch(new URL(route, workspace.apiUrl), {
      method: body ? 'POST' : 'GET', headers: {
        'X-Open-Design-Workspace': 'Bearer ' + workspace.token,
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...extra,
      }, ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal,
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('WORKSPACE_REQUEST_FAILED'); }
    return response;
  }
  async function dispatch(call: NimiIntegrationProviderCall) {
    const input = JSON.parse(call.inputJson);
    if (call.operation === op.create) {
      const result = await (await request('/api/projects', { id: randomUUID(), name: input.name, metadata: { kind: 'prototype' } })).json();
      return { id: result.project.id, name: result.project.name };
    }
    const { projects } = await (await request('/api/projects')).json();
    const personal = projects.filter((p: { workspaceId?: string; metadata?: { baseDir?: string } }) => !p.workspaceId && !p.metadata?.baseDir);
    if (call.operation === op.projects) return { projects: personal.map((p: { id: string; name: string }) => ({ id: p.id, name: p.name })) };
    if (!personal.some((p: { id: string }) => p.id === input.project)) throw new Error('PROJECT_UNAVAILABLE');
    const project = '/api/projects/' + encodeURIComponent(input.project);
    if (call.operation === op.messages) {
      const { conversations } = await (await request(project + '/conversations')).json();
      if (!conversations.length) return { messages: [] };
      const { messages } = await (await request(project + '/conversations/' + encodeURIComponent(conversations[0].id) + '/messages')).json();
      return { messages: messages.slice(-20).map((m: { role: string; content: string }) => ({ role: m.role, content: String(m.content || '').slice(0, 4096) })) };
    }
    if (call.operation === op.submit) {
      const response = await (await request('/api/runs', { projectId: input.project, agentId: 'nimi', sessionMode: 'design', message: input.prompt, currentPrompt: input.prompt, clientRequestId: randomUUID() })).json();
      return { id: response.runId };
    }
    if (call.operation === op.status || call.operation === op.stop) {
      const run = '/api/runs/' + encodeURIComponent(input.run);
      const result = await (await request(run)).json();
      if (result.projectId !== input.project) throw new Error('RUN_UNAVAILABLE');
      if (call.operation === op.stop) await request(run + '/cancel', { origin: 'user_stop' });
      return { status: result.status };
    }
    if (call.operation !== op.files && call.operation !== op.read) throw new Error('UNKNOWN_OPERATION');
    const listing = await (await request(project + '/files')).json();
    const files = listing.files.map((f: { name: string; size: number; mtime: number; mime: string }) => ({ name: f.name, size: f.size, version: String(f.mtime) + '-' + f.size, mime: f.mime }));
    if (call.operation === op.files) return { files };
    const file = files.find((f: { name: string }) => f.name === input.file);
    if (!file || file.version !== input.version || input.offset > file.size) throw new Error('FILE_CHANGED');
    if (input.offset === file.size) return { base64: '', done: true };
    const parts = file.name.split('/');
    if (parts.some((v: string) => !v || v === '.' || v === '..' || v.includes('\\'))) throw new Error('INVALID_FILE');
    const stopAt = Math.min(file.size, input.offset + DESIGN_CHUNK_BYTES);
    const response = await request(project + '/raw/' + parts.map(encodeURIComponent).join('/'), undefined, { Range: 'bytes=' + input.offset + '-' + (stopAt - 1) });
    if ((response.status !== 206 && file.size > DESIGN_CHUNK_BYTES) || Number(response.headers.get('content-length')) !== stopAt - input.offset) {
      await response.body?.cancel(); throw new Error('FILE_RANGE_UNAVAILABLE');
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== stopAt - input.offset) throw new Error('FILE_CHANGED');
    return { base64: bytes.toString('base64'), done: stopAt === file.size };
  }
  try {
    while (!signal.aborted) {
      const batch = await integration.pollProvider({ waitMs: 25000 });
      if (signal.aborted) break;
      for (const call of batch.calls) {
        if (!call.consumerRef) continue;
        let resultJson = '', errorCode = '';
        try { resultJson = JSON.stringify(await dispatch(call)); }
        catch (error) { errorCode = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'DESIGN_OPERATION_FAILED'; }
        if (!signal.aborted) await integration.completeProvider({ callId: call.callId, resultJson, errorCode });
      }
    }
  } finally { signal.removeEventListener('abort', stop); if (!signal.aborted) stop(); }
}
