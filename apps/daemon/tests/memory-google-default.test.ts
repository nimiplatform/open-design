import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { extractWithLLM } from '../src/memory-llm.js';
import { memoryDir, writeMemoryConfig } from '../src/memory.js';
import { __resetExtractionsForTests, listExtractions } from '../src/memory-extractions.js';
import { memoryProvider, useMemoryHost } from './helpers/memory-host.js';

const dataDir = path.join(process.env.OD_DATA_DIR as string, 'memory-google-default-test');
const generate = useMemoryHost();

beforeEach(async () => {
  await fsp.rm(memoryDir(dataDir), { recursive: true, force: true });
  __resetExtractionsForTests();
  await writeMemoryConfig(dataDir, { chatExtractionEnabled: true });
});

describe('memory extraction with a legacy Google chat provider', () => {
  it('leaves model selection to Nimi when chatProvider omits a model', async () => {
    const signal = new AbortController().signal;
    await extractWithLLM(
      dataDir,
      { userMessage: 'I prefer dark mode.', assistantMessage: 'Noted.' },
      {
        signal,
        projectRoot: null,
        chatAgentId: null,
        chatProvider: {
          provider: 'google',
          apiKey: 'google-test-key',
          baseUrl: 'https://generativelanguage.googleapis.com',
          apiVersion: '',
          model: '',
        },
      },
    );

    expect(generate).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('memory extractor'),
      expect.stringContaining('I prefer dark mode.'),
      signal,
    );
    expect(JSON.stringify(generate.mock.calls)).not.toMatch(/google-test-key|googleapis\.com|gemini-/i);
    expect(listExtractions()[0]).toMatchObject({
      phase: 'success', provider: memoryProvider, proposedCount: 0, writtenCount: 0,
    });
  });
});
