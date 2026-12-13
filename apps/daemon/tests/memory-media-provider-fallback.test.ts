import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as mediaConfig from '../src/media/config.js';
import { __resetExtractionsForTests, listExtractions } from '../src/memory-extractions.js';
import { extractWithLLM } from '../src/memory-llm.js';
import { listMemoryEntries, writeMemoryConfig } from '../src/memory.js';
import { memoryProvider, useMemoryHost } from './helpers/memory-host.js';

describe('memory extraction with saved media providers', () => {
  const generate = useMemoryHost();
  let root: string;
  let dataDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-memory-media-provider-'));
    dataDir = path.join(root, 'data');
    projectRoot = path.join(root, 'project');
    await mkdir(projectRoot, { recursive: true });
    await writeMemoryConfig(dataDir, { chatExtractionEnabled: true });
    __resetExtractionsForTests();
    vi.stubEnv('OD_MEDIA_CONFIG_DIR', path.join(root, 'media'));
    const resolveProvider = vi.spyOn(mediaConfig, 'resolveProviderConfig')
      .mockRejectedValue(new Error('Unexpected media credential lookup'));
    return () => {
      try {
        expect(resolveProvider).not.toHaveBeenCalled();
      } finally {
        resolveProvider.mockRestore();
      }
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function writeMediaConfig(config: unknown) {
    const file = path.join(root, 'media', 'media-config.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(config), 'utf8');
  }

  it('writes Nimi memory without using a saved MiniMax media key or its model', async () => {
    await writeMediaConfig({
      providers: {
        minimax: {
          apiKey: 'minimax-test-key',
          baseUrl: 'https://api.minimaxi.chat/v1',
          model: 'minimax-image-01',
        },
      },
    });

    generate.mockResolvedValueOnce(JSON.stringify({
      entries: [{
        type: 'feedback',
        name: 'Dark demos',
        description: 'Prefers dark demos',
        body: 'The user prefers dark UI demos.',
      }],
    }));

    const suggestions = await extractWithLLM(
      dataDir,
      { userMessage: 'I prefer dark UI demos.', assistantMessage: 'Noted.' },
      { projectRoot, chatAgentId: null },
    );

    expect(suggestions).toEqual([
      expect.objectContaining({ type: 'feedback', name: 'Dark demos' }),
    ]);
    expect(generate).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('memory extractor'),
      expect.stringContaining('I prefer dark UI demos.'),
      expect.any(AbortSignal),
    );
    expect(listExtractions()[0]).toMatchObject({
      phase: 'success', provider: memoryProvider, writtenCount: 1,
    });
    expect(JSON.stringify([generate.mock.calls, listExtractions()])).not.toMatch(/minimax/i);
  });

  it('lets Nimi return an empty extraction when the saved provider is audio-only', async () => {
    await writeMediaConfig({
      providers: { elevenlabs: { apiKey: 'elevenlabs-test-key' } },
    });

    const suggestions = await extractWithLLM(
      dataDir,
      { userMessage: 'Remember that I prefer quiet transitions.' },
      { projectRoot, chatAgentId: null },
    );

    expect(suggestions).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(listExtractions()[0]).toMatchObject({
      phase: 'success', provider: memoryProvider, proposedCount: 0, writtenCount: 0,
    });
    expect(JSON.stringify([generate.mock.calls, listExtractions()])).not.toContain('elevenlabs-test-key');
  });

  it('reports Nimi denial without falling back to a text-capable or audio-only media key', async () => {
    await writeMediaConfig({
      providers: {
        minimax: { apiKey: 'minimax-test-key' },
        elevenlabs: { apiKey: 'elevenlabs-test-key' },
      },
    });
    generate.mockRejectedValueOnce(new Error('Nimi request denied'));

    const suggestions = await extractWithLLM(
      dataDir,
      { userMessage: 'Remember that I prefer quiet transitions.' },
      { projectRoot, chatAgentId: 'gemini' },
    );

    expect(suggestions).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(listExtractions()).toEqual([
      expect.objectContaining({ phase: 'failed', provider: memoryProvider, error: 'Nimi request denied' }),
    ]);
    expect(JSON.stringify([generate.mock.calls, listExtractions()])).not.toMatch(/minimax|elevenlabs/i);
    await expect(listMemoryEntries(dataDir)).resolves.toEqual([]);
  });
});
