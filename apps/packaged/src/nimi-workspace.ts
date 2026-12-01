import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { asNimiError } from '@nimiplatform/sdk';
import { provideOpenDesign } from './nimi-integration.js';
import { generateDesignMedia, type DesignMediaInput } from './nimi-media.js';
import type { NimiLocalAppTextTurnInput } from '@nimiplatform/sdk/app';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';

import type { DesktopRuntime } from '@open-design/desktop/main';

export class OpenDesignWorkspace {
  constructor(private readonly native: () => DesktopRuntime | undefined, private readonly desktopAuth: Buffer) {}
  apiUrl?: URL;
  readonly token = randomBytes(32).toString('hex');
  private readonly lifetime = new AbortController();
  private worker?: ChildProcess;

  async start(services: NimiElectronAppBusinessServices, root: string, profile: string, rendererOrigin: string, packaged: boolean) {
    const { signal } = this.lifetime;
    const document = await services.storage.readJson('open-design/workspace.json').catch(error => {
      if (['NOT_FOUND', 'not-found'].includes(asNimiError(error).reasonCode)) return { value: null };
      throw error;
    });
    signal.throwIfAborted();
    let id = document.value;
    if (id === null) {
      id = randomUUID();
      await services.storage.writeJson('open-design/workspace.json', id);
    }
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid OpenDesign workspace identifier');
    }
    const directory = path.join(profile, 'workspaces', id);
    await mkdir(directory, { recursive: true });
    signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = {
      OD_DATA_DIR: directory, OD_PORT: packaged ? '0' : '1477', OD_WEB_PORT: new URL(rendererOrigin).port, OD_ALLOWED_ORIGINS: rendererOrigin, OD_API_TOKEN: this.token,
      OD_NIMI_WORKSPACE: '1', OD_REQUIRE_DESKTOP_AUTH: '1', OD_WORKSPACE_ROOT: root, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
    };
    const systemKeys = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'LANG']);
    for (const [key, value] of Object.entries(process.env)) {
      if (systemKeys.has(key.toUpperCase())) env[key] = value;
    }
    if (packaged) env.OD_RESOURCE_ROOT = path.join(root, 'content');
    const executable = packaged ? path.join(root, 'bin', process.platform === 'win32' ? 'node.exe' : 'node') : 'node';
    const worker = fork(path.join(root, 'apps/daemon/dist/nimi-worker.js'), [], {
      cwd: root, env, execPath: executable, execArgv: [], silent: true, serialization: 'json',
    });
    const ready = Promise.withResolvers<void>();
    this.worker = worker;
    worker.send({ kind: 'desktop-auth', secret: this.desktopAuth.toString('base64') });
    worker.stdout?.setEncoding('utf8').pipe(process.stdout);
    worker.stderr?.setEncoding('utf8').pipe(process.stderr);
    const calls = new Map<string, AbortController>();
    worker.on('message', (message: { kind: string; id: string; operation: string; input: unknown; url?: string }) => {
      if (message.kind === 'ready' && message.url) {
        this.apiUrl = new URL(message.url);
        ready.resolve();
        void provideOpenDesign(services, this, signal).catch(error => {
          if (!signal.aborted) console.error('[OpenDesign companion]', error instanceof Error ? error.message : String(error));
        });
        return;
      }
      if (message.kind === 'cancel') { calls.get(message.id)?.abort(); return; }
      if (message.kind !== 'request' || signal.aborted) return;
      const controller = new AbortController();
      calls.set(message.id, controller);
      const active = AbortSignal.any([signal, controller.signal]);
      const execute = async () => {
        const native = this.native();
        if (native) {
          if (message.operation === 'export.pdf') return native.exportPdf(message.input as Parameters<DesktopRuntime['exportPdf']>[0]);
          if (message.operation === 'export.artifact') return native.exportArtifact(message.input as Parameters<DesktopRuntime['exportArtifact']>[0]);
          if (message.operation === 'render.frames') return native.renderFrames(message.input as Parameters<DesktopRuntime['renderFrames']>[0]);
          if (message.operation === 'render.slides') return native.renderSlides(message.input as Parameters<DesktopRuntime['renderSlides']>[0]);
        }
        if (message.operation === 'voice.options') {
          const result = await services.aiConfig.listOptions({ kind: 'preset-voices' });
          active.throwIfAborted();
          if (result.kind !== 'preset-voices') throw new Error('Voice options unavailable');
          return { voices: result.options.map(({ voiceId, name, supportedLangs }) => ({ voiceId, name, supportedLangs })), truncated: result.truncated };
        }
        if (message.operation === 'design.turn') {
          const input = message.input as NimiLocalAppTextTurnInput;
          return services.ai.scenario.execute({ type: 'text-generate', messages: input.messages, tools: input.tools, ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}) }, { signal: active });
        }
        if (message.operation === 'media.generate') return generateDesignMedia(services, message.input as DesignMediaInput, active, message.id);
        throw new Error('Unsupported OpenDesign operation');
      };
      const reply = (data: object) => { if (worker.connected && !signal.aborted) worker.send({ kind: 'reply', id: message.id, ...data }); };
      void execute().then(value => reply({ value }), error => reply({ error: error instanceof Error ? error.message : String(error) })).finally(() => calls.delete(message.id));
    });
    worker.once('exit', (code, reason) => {
      this.apiUrl = undefined;
      ready.reject(new Error('OpenDesign workspace exited during startup'));
      if (!signal.aborted) console.error('[OpenDesign workspace] exited', code, reason);
    });
    worker.once('error', error => ready.reject(error));
    await ready.promise;
  }

  stop() {
    this.lifetime.abort();
    if (this.worker?.connected) this.worker.disconnect();
    this.worker?.kill();
  }
}
