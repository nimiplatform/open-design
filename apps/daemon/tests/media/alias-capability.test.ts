import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DESIGN_MEDIA_SLOTS } from '@open-design/contracts';
import * as vela from '../../src/integrations/vela-command.js';
import * as mediaConfig from '../../src/media/config.js';
import { generateMedia } from '../../src/media/index.js';
import { callDesignHost } from '../../src/nimi-host-client.js';

vi.mock('../../src/nimi-host-client.js', () => ({ callDesignHost: vi.fn() }));
const host = vi.mocked(callDesignHost);
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2uoAAAAASUVORK5CYII=';

describe('media aliases and catalog capabilities', () => {
  let root: string;
  let projectRoot: string;
  let projectsRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-media-alias-cap-'));
    projectRoot = path.join(root, 'project-root');
    projectsRoot = path.join(root, 'data', 'projects');
    await mkdir(projectsRoot, { recursive: true });
    vi.stubEnv('OD_MEDIA_MODEL_ALIASES', undefined);
    vi.stubEnv('OD_MEDIA_CONFIG_DIR', undefined);
    vi.stubEnv('OD_DATA_DIR', path.join(root, 'data'));
    vi.stubEnv('OD_OPENAI_API_KEY', 'test-only-legacy-key');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected direct media request')));
    host.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it('keeps image options on the Nimi host despite a stored deployment alias', async () => {
    const model = DESIGN_MEDIA_SLOTS.image.id;
    const prompt = 'A watercolor shiba inu under cherry blossoms';
    await writeFile(path.join(root, 'data', 'media-config.json'), JSON.stringify({
      providers: { openai: { apiKey: 'stored-legacy-key', baseUrl: 'https://example.test/v1' } },
      aliases: { [model]: 'azure-dalle3-deployment' },
    }), 'utf8');
    expect(await mediaConfig.resolveModelAlias(projectRoot, model)).toBe('azure-dalle3-deployment');
    host.mockResolvedValueOnce({ mime: 'image/png', base64: PNG_BASE64 });

    const result = await generateMedia({
      projectRoot, projectsRoot, projectId: 'project-1', surface: 'image', model,
      prompt, aspect: '1:1', quality: 'hd', output: 'aliased.png',
    });

    expect(host).toHaveBeenCalledOnce();
    expect(host).toHaveBeenCalledWith('media.generate', {
      surface: 'image', prompt, aspect: '1:1', quality: 'hd', refs: [],
    }, expect.any(AbortSignal));
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ providerId: 'nimi', providerNote: 'Nimi', name: 'aliased.png', usedStubFallback: false });
    expect(await readFile(path.join(projectsRoot, 'project-1', result.name))).toEqual(Buffer.from(PNG_BASE64, 'base64'));
  });

  it('keeps speech and voice on the Nimi host despite an environment alias', async () => {
    const model = DESIGN_MEDIA_SLOTS.speech.id;
    vi.stubEnv('OD_MEDIA_MODEL_ALIASES', JSON.stringify({ [model]: 'custom-tts-deployment' }));
    expect(await mediaConfig.resolveModelAlias(projectRoot, model)).toBe('custom-tts-deployment');
    const audio = Buffer.from([1, 2, 3, 4]);
    host.mockResolvedValueOnce({ mime: 'audio/mpeg', base64: audio.toString('base64') });

    const result = await generateMedia({
      projectRoot, projectsRoot, projectId: 'project-1', surface: 'audio', audioKind: 'speech',
      model, prompt: 'Hello there.', voice: 'warm and slow', output: 'aliased.mp3',
    });

    expect(host).toHaveBeenCalledOnce();
    expect(host).toHaveBeenCalledWith('media.generate', {
      surface: 'audio', audioKind: 'speech', prompt: 'Hello there.', voice: 'warm and slow', refs: [],
    }, expect.any(AbortSignal));
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ providerId: 'nimi', providerNote: 'Nimi', name: 'aliased.mp3', usedStubFallback: false });
    expect(await readFile(path.join(projectsRoot, 'project-1', result.name))).toEqual(audio);
  });

  it.each([
    ...[
      'dall-e-3', 'gpt-image-2', 'minimax-image-01', 'custom-image', 'openai/gpt-image-2', 'gemini-3.1-flash-image-preview',
      'codex-gpt-image-2', 'nano-banana', 'nano-banana-2', 'nano-banana-2-lite',
      'vela/gpt-image-2', 'vela/nano-banana-2', 'vela/seedream-5.0', 'vela/seedream-5.0-pro', 'vela/seedream-5.5',
      'vela/future-image-pro', 'vela/not-in-catalogue', 'vela/wide-default',
      'vela/t2i-only-image', 'vela/single-ref-image', 'vela/t2i-tiered-no-profiles',
      'aihubmix-gpt-image-1', 'aihubmix-qwen-image-2.0-pro', 'aihubmix-gemini-2.5-flash-image',
      'senseaudio-image-2.0-260319', 'senseaudio-image-1.0-260319', 'doubao-seedream-5-0-260128',
      'openrouter/google/gemini-2.5-flash-image', 'openrouter/black-forest-labs/flux-1.1-pro',
    ].map((model) => ({ model, alias: DESIGN_MEDIA_SLOTS.image.id, request: { surface: 'image' } as const })),
    ...[
      'vela/doubao-seedance-2-0-260128', 'vela/doubao-seedance-2-5-260628',
      'openrouter/bytedance/seedance-2.0', 'openrouter/bytedance/seedance-2.0:1080p', 'xAI/grok-imagine-video',
    ].map((model) => ({ model, alias: DESIGN_MEDIA_SLOTS.video.id, request: { surface: 'video' } as const })),
    ...['gpt-4o-mini-tts', 'elevenlabs-v3', 'grok-tts', 'senseaudio-tts', 'aihubmix-tts-1'].map((model) => ({
      model, alias: DESIGN_MEDIA_SLOTS.speech.id, request: { surface: 'audio', audioKind: 'speech' } as const,
    })),
    { model: 'elevenlabs-sfx', alias: DESIGN_MEDIA_SLOTS.sfx.id, request: { surface: 'audio', audioKind: 'sfx' } },
    { model: DESIGN_MEDIA_SLOTS.music.id, alias: DESIGN_MEDIA_SLOTS.speech.id, request: { surface: 'audio', audioKind: 'speech' } },
    { model: DESIGN_MEDIA_SLOTS.video.id, alias: DESIGN_MEDIA_SLOTS.image.id, request: { surface: 'image' } },
  ] as const)('rejects $model even when aliased to the requested slot $alias', async ({ model, alias, request }) => {
    const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
    const credentials = vi.spyOn(mediaConfig, 'resolveProviderConfig');
    const cli = vi.spyOn(vela, 'runVelaCommand').mockRejectedValue(new Error('Unexpected Vela command'));
    const generate = () => generateMedia({
      projectRoot, projectsRoot, projectId: 'project-1', model, prompt: 'Rain', ...request,
    });
    try {
      await expect(generate()).rejects.toThrow(/not registered/);
      vi.stubEnv('OD_MEDIA_MODEL_ALIASES', JSON.stringify({ [model]: alias }));
      expect(await mediaConfig.resolveModelAlias(projectRoot, model)).toBe(alias);
      await expect(generate()).rejects.toThrow(/not registered/);
      expect(credentials).not.toHaveBeenCalled();
      expect(cli).not.toHaveBeenCalled();
      expect(host).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(await readdir(projectsRoot)).toEqual([]);
    } finally {
      cli.mockRestore();
      credentials.mockRestore();
      home.mockRestore();
    }
  });
});
