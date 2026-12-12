import { writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { callDesignHost, connectDesignWorker } from '../src/nimi-host-client.js';

function parentChannel() {
  const parent = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() });
  vi.stubGlobal('process', parent);
  return parent;
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const request = async (signal: AbortSignal) => callDesignHost('voice.options', {}, signal);

it('never sends a design request to an unrelated IPC parent', async () => {
  const parent = parentChannel();
  const controller = new AbortController();
  const result = request(controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow(/disconnected/);
  expect(parent.send).not.toHaveBeenCalled();
});

it('matches replies and ends unfinished calls when the workspace host disconnects', async () => {
  const parent = parentChannel();
  connectDesignWorker();
  const controller = new AbortController();
  const completed = request(controller.signal);
  const { id } = parent.send.mock.calls[0]![0];
  parent.emit('message', { kind: 'reply', id, value: ['voice'] });
  await expect(completed).resolves.toEqual(['voice']);

  const pending = request(controller.signal);
  parent.connected = false;
  parent.emit('disconnect');
  controller.abort();
  await expect(pending).rejects.toThrow(/disconnected/);
  expect(parent.listenerCount('message')).toBe(0);
  expect(parent.send).toHaveBeenCalledTimes(2);
});

it('keeps the standalone CLI agents outside the supervised Nimi workspace', async () => {
  vi.stubEnv('OD_NIMI_WORKSPACE', undefined);
  vi.resetModules();
  const cli = await import('../src/runtimes/registry.js');
  expect(cli.AGENT_DEFS).toEqual(expect.arrayContaining(cli.SHIPPED_AGENT_DEFS));
  expect(cli.getAgentDef('nimi')).toBeNull();

  vi.stubEnv('OD_NIMI_WORKSPACE', '1');
  vi.resetModules();
  const hosted = await import('../src/runtimes/registry.js');
  expect(hosted.AGENT_DEFS.map(def => def.id)).toEqual(['nimi']);
  expect(hosted.getAgentDef(cli.SHIPPED_AGENT_DEFS[0]!.id)).toBeNull();
});

it('detects a same-named CLI profile as a local executable', async () => {
  const config = path.join(process.env.OD_DATA_DIR!, 'test-agent-profiles.json');
  vi.stubEnv('OD_NIMI_WORKSPACE', undefined);
  vi.stubEnv('OD_AGENT_PROFILES_CONFIG', config);
  const bin = path.join(process.env.OD_DATA_DIR!, 'absent-runner');
  await writeFile(config, JSON.stringify([{ id: 'nimi', name: 'Private agent', bin }]));
  try {
    vi.resetModules();
    const { getAgentDef } = await import('../src/runtimes/registry.js');
    const { detectAgent } = await import('../src/runtimes/detection.js');
    const profile = getAgentDef('nimi')!;
    expect(profile.name).toBe('Private agent');
    expect(await detectAgent(profile)).toMatchObject({ available: false, name: 'Private agent', modelsSource: 'fallback' });
  } finally {
    await rm(config);
  }
});
