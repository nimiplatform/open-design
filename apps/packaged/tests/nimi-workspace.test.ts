import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import { expect, it, vi } from 'vitest';
import { OpenDesignWorkspace } from '../src/nimi-workspace.js';

it('drops the workspace URL and cancels an in-flight design when the daemon disconnects', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'od-workspace-'));
  const workspace = new OpenDesignWorkspace(() => undefined, Buffer.alloc(32));
  const daemon = path.join(root, 'apps/daemon/dist');
  let active: AbortSignal | undefined;
  const services = {
    storage: { readJson: async () => ({ value: randomUUID() }) },
    ai: { scenario: { execute: (_input: unknown, { signal }: { signal: AbortSignal }) => {
      active = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    } } },
  } as unknown as NimiElectronAppBusinessServices;
  try {
    await mkdir(daemon, { recursive: true });
    await writeFile(path.join(daemon, 'nimi-worker.js'), `
      process.once('message', () => {
        process.send({kind: 'ready', url: 'http://127.0.0.1:1477'});
        process.send({kind: 'request', id: 'turn', operation: 'design.turn', input: { messages: [] }},
          () => process.disconnect());
      });
    `);
    await workspace.start(services, root, root, 'http://127.0.0.1:3000', false);
    await vi.waitFor(() => {
      expect(active?.aborted).toBe(true);
      expect(workspace.signal.aborted).toBe(true);
      expect(workspace.apiUrl).toBeUndefined();
    }, { timeout: 3000 });
  } finally {
    workspace.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
