import type http from 'node:http';
import { promises as dnsPromises } from 'node:dns';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import * as platform from '@open-design/platform';
import * as designHost from '../src/nimi-host-client.js';
import { startServer } from '../src/server.js';
import { proxyDispatcherRequestInit, testProviderConnection } from '../src/connectionTest.js';
import { appendVersionedApiPath, callFinalizeProviderWithRetry } from '../src/design/finalize-design.js';
import { BYOK_AIHUBMIX_TOOLS, BYOK_SENSEAUDIO_TOOLS, executeGenerateImage } from '../src/byok-tools.js';
import {
  AIHUBMIX_APP_CODE,
  aihubmixAppCodeHeader,
  aihubmixOriginFromBase,
  classifyAIHubMixModel,
} from '../src/integrations/aihubmix.js';
import { googleStreamGenerateContentUrl } from '../src/integrations/google-models.js';
import { listElevenLabsVoiceOptions } from '../src/integrations/elevenlabs-voices.js';

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

// The Nimi App removes the streaming gateway in both standalone and
// supervised processes. Keep upstream-only scenarios identifiable by title.
// The HTTP rejection checks below always run, even if a handler reappears.
const manifest = new URL('../../../nimi.app.yaml', import.meta.url);
const isNimiApp = existsSync(manifest) && readFileSync(manifest, 'utf8')
  .split(/\r?\n/).includes('app_id: io.github.nimiplatform.open-design');

const providers = [
  { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-test' },
  { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-test' },
  { provider: 'azure', baseUrl: 'https://resource.openai.azure.com', model: 'deployment-one' },
  { provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.0-flash' },
  { provider: 'ollama', baseUrl: 'https://ollama.example.com', model: 'llama3' },
  { provider: 'senseaudio', baseUrl: 'https://api.senseaudio.cn', model: 'senseaudio-s2' },
  { provider: 'aihubmix', baseUrl: 'https://aihubmix.com/v1', model: 'gpt-4o' },
] as const;

const finalizeInput = {
  apiKey: 'sk-test',
  model: 'm',
  maxTokens: 1234,
  systemPrompt: 'be brief',
  userPrompt: 'hello',
};

const imageContext = {
  projectRoot: process.env.OD_DATA_DIR!,
  projectsRoot: path.join(process.env.OD_DATA_DIR!, 'projects'),
  projectId: 'test-project',
  upstreamApiKey: 'sa-test',
  upstreamBaseUrl: 'https://api.senseaudio.cn',
};

function mockAzureTokenRetry() {
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      error: {
        message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
        type: 'invalid_request_error',
        param: 'max_tokens',
        code: 'unsupported_parameter',
      },
    }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('API proxy routes', () => {
  const realFetch = globalThis.fetch;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected startup request')));
    vi.spyOn(dnsPromises, 'lookup').mockRejectedValue(new Error('Unexpected startup DNS lookup'));
    const started = await startServer({ port: 0, returnServer: true }) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected outbound request')));
    vi.spyOn(dnsPromises, 'lookup').mockImplementation((async () => [
      { address: '203.0.113.10', family: 4 },
    ]) as unknown as typeof dnsPromises.lookup);
    vi.spyOn(platform, 'resolveSystemProxyEnv').mockReturnValue({});
    for (const key of [
      'OD_TAVILY_API_KEY', 'TAVILY_API_KEY', 'OD_ELEVENLABS_API_KEY', 'ELEVENLABS_API_KEY',
      'OD_ALLOWED_INTERNAL_HOSTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
      ...(process.platform === 'win32' ? [] : ['http_proxy', 'https_proxy', 'all_proxy']),
    ]) vi.stubEnv(key, undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it.each(providers)('rejects the retired $provider streaming route without side effects', async ({
    provider, baseUrl: providerUrl, model,
  }) => {
    const projectId = `retired-proxy-${provider}`;
    const created = await realFetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: projectId, name: projectId }),
    });
    expect(created.status).toBe(200);

    const projectState = async () => {
      const state: unknown[] = [];
      for (const route of [
        `/api/projects/${projectId}/files`,
        `/api/projects/${projectId}/conversations`,
        `/api/projects/${projectId}/media/tasks?includeDone=1`,
        `/api/runs?projectId=${projectId}`,
      ]) {
        const result = await realFetch(baseUrl + route);
        expect(result.status, route).toBe(200);
        state.push(await result.json());
      }
      return state;
    };

    const before = await projectState();
    vi.mocked(dnsPromises.lookup).mockClear();
    const upstream = vi.fn().mockRejectedValue(new Error('Unexpected provider request'));
    vi.stubGlobal('fetch', upstream);
    const host = vi.spyOn(designHost, 'callDesignHost').mockRejectedValue(new Error('Unexpected host request'));
    const valid = {
      projectId,
      baseUrl: providerUrl,
      model,
      apiKey: 'sk-legacy-fixture',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const route = `/api/proxy/${provider}/stream`;
    for (const [scenario, body] of [
      ['valid', valid],
      ['disabled', { ...valid, reasoningExecution: { mode: 'disabled' } }],
      ['tool request', { ...valid, messages: [{ role: 'user', content: 'generate_image: draw a cat' }] }],
      ...(provider === 'aihubmix' ? [
        ['Anthropic wire', { ...valid, model: 'claude-opus-4-8' }],
        ['Gemini wire', { ...valid, model: 'gemini-2.0-flash' }],
      ] as const : []),
      ['missing key', { ...valid, apiKey: undefined }],
      ['missing model', { ...valid, model: undefined }],
      ['missing project', { ...valid, projectId: undefined }],
      ['unsafe project', { ...valid, projectId: '../escape' }],
      ['metadata host', { ...valid, baseUrl: 'http://169.254.169.254/latest/meta-data' }],
      ['loopback', { ...valid, baseUrl: 'http://127.0.0.1:11434/v1' }],
      ['plugin', { ...valid, pluginId: 'sample-plugin' }],
      ['snapshot', { ...valid, appliedPluginSnapshotId: '00000000-0000-0000-0000-000000000000' }],
    ] as const) {
      const res = await realFetch(baseUrl + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status, scenario).toBe(404);
      expect(res.headers.get('content-type')).not.toContain('text/event-stream');
      await expect(res.text()).resolves.not.toContain(valid.apiKey);
    }
    expect(dnsPromises.lookup).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
    expect(await projectState()).toEqual(before);
  });

  it('rejects the retired ElevenLabs voice endpoint without contacting a provider or host', async () => {
    const upstream = vi.fn().mockRejectedValue(new Error('Unexpected voice request'));
    vi.stubGlobal('fetch', upstream);
    const host = vi.spyOn(designHost, 'callDesignHost').mockRejectedValue(new Error('Unexpected voice request'));
    const res = await realFetch(`${baseUrl}/api/media/providers/elevenlabs/voices?limit=100`);
    expect(res.status).toBe(404);
    expect(dnsPromises.lookup).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
  });

  // These cases assert SSE framing performed only by the removed HTTP handlers.
  it.skipIf(isNimiApp)('converts OpenAI-compatible CRLF SSE chunks into proxy delta/end events', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'data: {"choices":[{"delta":',
        'data: {"content":"hi"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\r\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/openai/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-test',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    await expect(res.text()).resolves.toContain('event: delta\ndata: {"delta":"hi"}');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sk-test' }),
        redirect: 'error',
      }),
    );
  });

  it.each(providers)('uses the live proxy dispatcher for $provider connection requests', async ({
    provider, baseUrl: providerUrl, model,
  }) => {
    const proxySpy = vi.spyOn(platform, 'resolveSystemProxyEnv').mockReturnValue({
      HTTPS_PROXY: 'http://system-proxy.internal:8443',
      NODE_USE_ENV_PROXY: '1',
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      error: { message: 'unauthorized' },
    }, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testProviderConnection({
      protocol: provider,
      baseUrl: providerUrl,
      apiKey: 'sk-test',
      model,
    })).resolves.toMatchObject({ ok: false, kind: 'auth_failed', status: 401 });

    expect(proxySpy).toHaveBeenCalledWith();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]?.dispatcher).toBeDefined();
    expect(fetchMock.mock.calls[0]![1]?.redirect).toBe('error');
  });

  it('uses the live proxy dispatcher for ElevenLabs voice discovery', async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), 'od-elevenlabs-proxy-route-'));
    vi.stubEnv('OD_MEDIA_CONFIG_DIR', configDir);
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, 'media-config.json'), JSON.stringify({
      providers: {
        elevenlabs: {
          apiKey: 'eleven-test-key',
          baseUrl: 'https://elevenlabs-gateway.example.test',
        },
      },
    }), 'utf8');

    const proxySpy = vi.spyOn(platform, 'resolveSystemProxyEnv').mockReturnValue({
      HTTPS_PROXY: 'http://system-proxy.internal:8443',
      NODE_USE_ENV_PROXY: '1',
    });
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      expect(url).toBe('https://elevenlabs-gateway.example.test/v2/voices?page_size=100');
      expect(init?.dispatcher).toBeDefined();
      expect(init?.headers).toMatchObject({ 'xi-api-key': 'eleven-test-key' });
      return Promise.resolve(Response.json({
        voices: [{ voice_id: 'voice-1', name: 'Rachel' }],
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const proxy = proxyDispatcherRequestInit();
    try {
      await expect(listElevenLabsVoiceOptions(configDir, {
        limit: 100,
        requestInit: proxy.requestInit,
      })).resolves.toEqual([{ voiceId: 'voice-1', name: 'Rachel' }]);
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) => input === 'https://elevenlabs-gateway.example.test/v2/voices?page_size=100' && init?.dispatcher,
        ),
      ).toBe(true);
    } finally {
      await proxy.close();
      proxySpy.mockRestore();
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it('uses the live proxy dispatcher for Tavily research search', async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), 'od-tavily-proxy-route-'));
    vi.stubEnv('OD_MEDIA_CONFIG_DIR', configDir);
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, 'media-config.json'), JSON.stringify({
      providers: {
        tavily: {
          apiKey: 'tavily-test-key',
          baseUrl: 'https://tavily-gateway.example.test',
        },
      },
    }), 'utf8');

    const proxySpy = vi.spyOn(platform, 'resolveSystemProxyEnv').mockReturnValue({
      HTTPS_PROXY: 'http://system-proxy.internal:8443',
      NODE_USE_ENV_PROXY: '1',
    });
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      expect(url).toBe('https://tavily-gateway.example.test/search');
      expect(init?.dispatcher).toBeDefined();
      return Promise.resolve(Response.json({
        answer: 'Proxy-safe summary',
        results: [
          {
            title: 'Proxy-safe source',
            url: 'https://example.test/source',
            content: 'Snippet',
          },
        ],
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const res = await realFetch(`${baseUrl}/api/research/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'proxy-aware research',
          providers: ['tavily'],
        }),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual(expect.objectContaining({
        query: 'proxy-aware research',
        provider: 'tavily',
        summary: 'Proxy-safe summary',
        sources: [
          expect.objectContaining({
            title: 'Proxy-safe source',
            url: 'https://example.test/source',
          }),
        ],
      }));
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) => input === 'https://tavily-gateway.example.test/search' && init?.dispatcher,
        ),
      ).toBe(true);
    } finally {
      proxySpy.mockRestore();
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed proxy configuration before making an Anthropic request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('HTTP_PROXY', 'not a valid proxy url');

    await expect(testProviderConnection({
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
      model: 'claude-test',
    })).resolves.toMatchObject({ ok: false, kind: 'unknown' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Regression: appendVersionedApiPath needs to thread three shapes:
  //   * bare host                  → inject /v1 (api.openai.com)
  //   * sub-path containing /vN    → no inject (api.deepinfra.com/v1/openai)
  //   * sub-path without /vN       → inject /v1 (api.deepseek.com/anthropic)
  // The earlier end-of-path check broke the second case; a "non-empty
  // path → respect verbatim" intermediate fix broke the third. Pin all
  // three so neither regression returns.
  it.each([
    [
      'https://api.deepinfra.com/v1/openai',
      'https://api.deepinfra.com/v1/openai/chat/completions',
    ],
    [
      'https://api.deepinfra.com/v1/openai/',
      'https://api.deepinfra.com/v1/openai/chat/completions',
    ],
    [
      'https://openrouter.ai/api/v1',
      'https://openrouter.ai/api/v1/chat/completions',
    ],
    [
      'https://api.openai.com',
      'https://api.openai.com/v1/chat/completions',
    ],
    [
      'https://api.openai.com/',
      'https://api.openai.com/v1/chat/completions',
    ],
  ])('routes OpenAI baseUrl %s to %s', (input, expected) => {
    expect(appendVersionedApiPath(input, '/chat/completions')).toBe(expected);
  });

  // Anthropic-compatible gateways may include a non-versioned subpath.
  it.each([
    [
      'https://api.anthropic.com',
      'https://api.anthropic.com/v1/messages',
    ],
    [
      'https://api.deepseek.com/anthropic',
      'https://api.deepseek.com/anthropic/v1/messages',
    ],
    [
      'https://api.minimax.io/anthropic',
      'https://api.minimax.io/anthropic/v1/messages',
    ],
    [
      'https://token-plan-cn.xiaomimimo.com/anthropic',
      'https://token-plan-cn.xiaomimimo.com/anthropic/v1/messages',
    ],
    [
      'https://proxy.example.test/v1/',
      'https://proxy.example.test/v1/messages',
    ],
    [
      'https://proxy.example.test/custom/anthropic/v1/',
      'https://proxy.example.test/custom/anthropic/v1/messages',
    ],
  ])('routes Anthropic baseUrl %s to %s', (input, expected) => {
    expect(appendVersionedApiPath(input, '/messages')).toBe(expected);
  });

  it('allows loopback API base URLs for local OpenAI-compatible providers', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'llama-local' }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await testProviderConnection({
      protocol: 'openai',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'sk-local',
      model: 'llama-local',
    });

    expect(result).toMatchObject({ ok: true, kind: 'success' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:11434/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sk-local' }),
        redirect: 'error',
      }),
    );
  });

  it('allows IPv4-mapped loopback API base URLs for local OpenAI-compatible providers', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'llama-local' }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await testProviderConnection({
      protocol: 'openai',
      baseUrl: 'http://[::ffff:127.0.0.1]:11434/v1',
      apiKey: 'sk-local',
      model: 'llama-local',
    });

    expect(result).toMatchObject({ ok: true, kind: 'success' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://[::ffff:7f00:1]:11434/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sk-local' }),
        redirect: 'error',
      }),
    );
  });

  it('blocks private network API base URLs before proxying', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(testProviderConnection({
      protocol: 'openai',
      baseUrl: 'http://192.168.1.50:11434/v1',
      apiKey: 'sk-private',
      model: 'private-model',
    })).resolves.toMatchObject({ ok: false, kind: 'forbidden', detail: 'Internal IPs blocked' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'http://0.0.0.0:11434/v1',
    'http://100.64.0.1:11434/v1',
    'http://169.254.169.254/latest/meta-data',
    'http://224.0.0.1:11434/v1',
    'http://[::]/v1',
    'http://[::ffff:192.168.1.50]:11434/v1',
    'http://[fd00::1]:11434/v1',
    'http://[fe80::1]:11434/v1',
  ])('blocks local and private API base URL form %s before proxying', async (privateBaseUrl) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(testProviderConnection({
      protocol: 'openai',
      baseUrl: privateBaseUrl,
      apiKey: 'sk-private',
      model: 'private-model',
    })).resolves.toMatchObject({ ok: false, kind: 'forbidden', detail: 'Internal IPs blocked' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.skipIf(isNimiApp)('surfaces OpenAI-compatible in-stream error frames', async () => {
    vi.stubGlobal('fetch', vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse('data: {"error":{"message":"bad model"}}\n\n'));
    }));

    const res = await realFetch(`${baseUrl}/api/proxy/openai/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'bad-model',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    await expect(res.text()).resolves.toContain('Provider error: bad model');
  });

  // The non-streaming adapters below preserve the deployment, version and
  // token parameter rules. Azure's retry path lives in the connection probe.
  it('uses Azure deployment URLs and api-key auth', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'azure',
      baseUrl: 'https://resource.openai.azure.com',
      apiKey: 'azure-key',
      model: 'deployment-one',
      apiVersion: '2024-10-21',
      fetchImpl: fetchMock,
    });

    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe(
      'https://resource.openai.azure.com/openai/deployments/deployment-one/chat/completions?api-version=2024-10-21',
    );
    expect(upstreamInit?.headers).toMatchObject({ 'api-key': 'azure-key' });
    expect(upstreamInit?.redirect).toBe('error');
  });

  it('retries Azure OpenAI-compatible v1 alias requests with max_completion_tokens when max_tokens is rejected', async () => {
    const fetchMock = mockAzureTokenRetry();

    const result = await testProviderConnection({
      protocol: 'azure',
      baseUrl: 'https://resource.services.ai.azure.com/api/projects/project/openai/v1',
      apiKey: 'azure-key',
      model: 'prod',
      apiVersion: '',
    });
    expect(result).toMatchObject({ ok: true, kind: 'success' });

    const upstreamCalls = fetchMock.mock.calls;
    expect(upstreamCalls).toHaveLength(2);
    const firstBody = JSON.parse(String(upstreamCalls[0]![1]?.body));
    const secondBody = JSON.parse(String(upstreamCalls[1]![1]?.body));
    expect(firstBody).toMatchObject({
      model: 'prod',
      messages: [{ role: 'user', content: 'Reply with only: ok' }],
      max_tokens: 100,
      stream: false,
    });
    expect(firstBody).not.toHaveProperty('max_completion_tokens');
    expect(secondBody).toMatchObject({
      model: 'prod',
      messages: [{ role: 'user', content: 'Reply with only: ok' }],
      max_completion_tokens: 100,
      stream: false,
    });
    expect(secondBody).not.toHaveProperty('max_tokens');
  });

  it('retries Azure-hosted OpenAI protocol alias requests when max_tokens is rejected', async () => {
    const fetchMock = mockAzureTokenRetry();

    const result = await testProviderConnection({
      protocol: 'openai',
      baseUrl: 'https://resource.services.ai.azure.com/api/projects/project/openai/v1',
      apiKey: 'azure-key',
      model: 'gpt-chat-latest',
    });
    expect(result).toMatchObject({ ok: true, kind: 'success' });

    const upstreamCalls = fetchMock.mock.calls;
    expect(upstreamCalls).toHaveLength(2);
    expect(String(upstreamCalls[0]![0])).toBe(
      'https://resource.services.ai.azure.com/api/projects/project/openai/v1/chat/completions',
    );
    expect(upstreamCalls[0]![1]?.headers).toMatchObject({
      authorization: 'Bearer azure-key',
    });
    const firstBody = JSON.parse(String(upstreamCalls[0]![1]?.body));
    const secondBody = JSON.parse(String(upstreamCalls[1]![1]?.body));
    expect(firstBody).toMatchObject({
      model: 'gpt-chat-latest',
      max_tokens: 100,
      stream: false,
    });
    expect(secondBody).toMatchObject({
      model: 'gpt-chat-latest',
      max_completion_tokens: 100,
      stream: false,
    });
    expect(secondBody).not.toHaveProperty('max_tokens');
  });

  it('retries Azure deployment-mode requests with max_completion_tokens when max_tokens is rejected', async () => {
    const fetchMock = mockAzureTokenRetry();

    const result = await testProviderConnection({
      protocol: 'azure',
      baseUrl: 'https://resource.openai.azure.com',
      apiKey: 'azure-key',
      model: 'prod',
      apiVersion: '',
    });
    expect(result).toMatchObject({ ok: true, kind: 'success' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body));
    expect(firstBody).toMatchObject({ max_tokens: 100, stream: false });
    expect(firstBody).not.toHaveProperty('max_completion_tokens');
    expect(secondBody).toMatchObject({ max_completion_tokens: 100, stream: false });
    expect(secondBody).not.toHaveProperty('max_tokens');
  });

  it('keeps max_tokens for legacy OpenAI-compatible chat-completions payloads', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o',
      maxTokens: 4321,
      fetchImpl: fetchMock,
    });

    const [, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(upstreamInit?.body))).toMatchObject({
      model: 'gpt-4o',
      max_tokens: 4321,
      stream: false,
    });
    expect(JSON.parse(String(upstreamInit?.body))).not.toHaveProperty(
      'max_completion_tokens',
    );
  });

  it('keeps max_tokens for DeepSeek-style OpenAI-compatible hosts', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      maxTokens: 2222,
      fetchImpl: fetchMock,
    });

    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(JSON.parse(String(upstreamInit?.body))).toMatchObject({
      model: 'deepseek-chat',
      max_tokens: 2222,
      stream: false,
    });
    expect(JSON.parse(String(upstreamInit?.body))).not.toHaveProperty(
      'max_completion_tokens',
    );
  });

  it('keeps max_tokens for Azure gpt-4o deployment chat-completions payloads', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'azure',
      baseUrl: 'https://resource.openai.azure.com',
      apiKey: 'azure-key',
      model: 'gpt-4o',
      apiVersion: '',
      maxTokens: 3333,
      fetchImpl: fetchMock,
    });

    const [, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(upstreamInit?.body))).toMatchObject({
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hello' }],
      max_tokens: 3333,
      stream: false,
    });
    expect(JSON.parse(String(upstreamInit?.body))).not.toHaveProperty(
      'max_completion_tokens',
    );
  });

  it.each([
    ['anthropic', 'https://api.anthropic.com', 'https://api.anthropic.com/v1/messages'],
    ['openai', 'https://api.openai.com', 'https://api.openai.com/v1/chat/completions'],
    [
      'azure',
      'https://resource.openai.azure.com',
      'https://resource.openai.azure.com/openai/deployments/model-one/chat/completions?api-version=2024-10-21',
    ],
    [
      'google',
      'https://generativelanguage.googleapis.com',
      'https://generativelanguage.googleapis.com/v1beta/models/model-one:generateContent',
    ],
  ] as const)('disables upstream redirects for %s finalization requests', async (protocol, providerUrl, expectedUrl) => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed: redirect blocked'));
    await expect(callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol,
      baseUrl: providerUrl,
      apiKey: `${protocol}-key`,
      model: 'model-one',
      fetchImpl: fetchMock,
    })).rejects.toThrow('redirect blocked');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe(expectedUrl);
    expect(upstreamInit?.redirect).toBe('error');
  });

  it('keeps the default Azure api-version for deployment URLs when the field is blank', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'azure',
      baseUrl: 'https://resource.openai.azure.com',
      apiKey: 'azure-key',
      model: 'deployment-one',
      apiVersion: '',
      fetchImpl: fetchMock,
    });

    const [upstreamUrl] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe(
      'https://resource.openai.azure.com/openai/deployments/deployment-one/chat/completions?api-version=2024-10-21',
    );
  });

  it('omits Azure api-version for OpenAI-compatible v1 paths when the field is blank', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'azure',
      baseUrl: 'https://resource.services.ai.azure.com/api/projects/project/openai/v1',
      apiKey: 'azure-key',
      model: 'deployment-one',
      apiVersion: '',
      fetchImpl: fetchMock,
    });

    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe(
      'https://resource.services.ai.azure.com/api/projects/project/openai/v1/chat/completions',
    );
    expect(JSON.parse(String(upstreamInit?.body))).toMatchObject({
      model: 'deployment-one',
    });
  });

  it('removes copied Azure api-version query params for OpenAI-compatible v1 paths when the field is blank', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'azure',
      baseUrl:
        'https://resource.services.ai.azure.com/api/projects/project/openai/v1?api-version=2024-10-21',
      apiKey: 'azure-key',
      model: 'deployment-one',
      apiVersion: '',
      fetchImpl: fetchMock,
    });

    const [upstreamUrl] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe(
      'https://resource.services.ai.azure.com/api/projects/project/openai/v1/chat/completions',
    );
  });

  it.skipIf(isNimiApp)('surfaces Gemini safety blocks as proxy errors', async () => {
    vi.stubGlobal('fetch', vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse('data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n'));
    }));

    const res = await realFetch(`${baseUrl}/api/proxy/google/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'google-key',
        model: 'gemini-2.0-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    await expect(res.text()).resolves.toContain('Gemini blocked the prompt (SAFETY).');
  });

  it('forwards maxTokens to Gemini generation config', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'google-key',
      model: 'gemini-2.0-flash',
      maxTokens: 1234,
      fetchImpl: fetchMock,
    });

    const [, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(upstreamInit?.redirect).toBe('error');
    expect(JSON.parse(String(upstreamInit?.body))).toMatchObject({
      generationConfig: { maxOutputTokens: 1234 },
    });
  });

  it('normalizes Gemini model ids and base URLs in streaming URLs', () => {
    expect(googleStreamGenerateContentUrl(
      'https://generativelanguage.googleapis.com/v1beta',
      'models/gemini-2.0-flash',
    )).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse');
  });

  // Regression for PR #1176: the Ollama proxy fetch must also set
  // `redirect: 'error'`. Without it, a validated public host could
  // 3xx the daemon to a private/internal URL and slip past the
  // resolved-IP SSRF check that runs *before* the fetch.
  it('forwards redirect:error on the Ollama upstream fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'ollama',
      baseUrl: 'https://ollama.example.com',
      apiKey: 'ollama-key',
      model: 'llama3',
      fetchImpl: fetchMock,
    });

    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0]!;
    expect(String(upstreamUrl)).toBe('https://ollama.example.com/api/chat');
    expect(upstreamInit?.redirect).toBe('error');
  });

  // Chat defaults, envelope validation and tool injection belonged to the old
  // gateway. Direct protocol and media-tool contracts are exercised below.
  it.skipIf(isNimiApp)('streams delta + end for SenseAudio chat completions', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'data: {"choices":[{"delta":{"content":"sense"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    await expect(res.text()).resolves.toContain('event: delta\ndata: {"delta":"sense"}');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.senseaudio.cn/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sa-test' }),
        redirect: 'error',
      }),
    );
  });

  it.skipIf(isNimiApp)('defaults SenseAudio base URL to api.senseaudio.cn when caller omits it', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse('data: [DONE]\n\n'));
    });
    vi.stubGlobal('fetch', fetchMock);

    await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://api.senseaudio.cn/v1/chat/completions',
    );
  });

  it.skipIf(isNimiApp)('rejects SenseAudio requests that omit apiKey or model', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const missingKey = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(missingKey.status).toBe(400);

    const missingModel = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey: 'sa-test',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(missingModel.status).toBe(400);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disables upstream redirects for SenseAudio connection requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'ok' } }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testProviderConnection({
      protocol: 'senseaudio',
      baseUrl: 'https://api.senseaudio.cn',
      apiKey: 'sa-test',
      model: 'model-one',
    })).resolves.toMatchObject({ ok: true, kind: 'success' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.senseaudio.cn/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sa-test' }),
        redirect: 'error',
      }),
    );
  });

  it('exposes the generate_image declaration for both media tool executors', () => {
    for (const tools of [BYOK_SENSEAUDIO_TOOLS, BYOK_AIHUBMIX_TOOLS]) {
      expect(tools[0]).toMatchObject({
        type: 'function',
        function: { name: 'generate_image', parameters: { required: ['prompt'] } },
      });
    }
  });

  it('sends the AIHubMix bearer and application code with OpenAI-compatible requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'ok' } }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    expect(classifyAIHubMixModel('gpt-4o')).toBe('openai');
    await expect(testProviderConnection({
      protocol: 'aihubmix',
      baseUrl: 'https://aihubmix.com/v1',
      apiKey: 'ah-test',
      model: 'gpt-4o',
    })).resolves.toMatchObject({ ok: true, kind: 'success' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://aihubmix.com/v1/chat/completions',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer ah-test', 'APP-Code': AIHUBMIX_APP_CODE }),
      }),
    );
  });

  it('classifies native AIHubMix protocols and preserves the configured gateway origin', () => {
    expect(classifyAIHubMixModel('claude-opus-4-8')).toBe('anthropic');
    expect(classifyAIHubMixModel('gemini-2.0-flash')).toBe('gemini');
    expect(aihubmixOriginFromBase('https://aihubmix.com/v1')).toBe('https://aihubmix.com');
    expect(aihubmixAppCodeHeader()).toEqual({ 'APP-Code': AIHUBMIX_APP_CODE });
  });

  it.skipIf(isNimiApp)('injects generate_image tool definition on every SenseAudio request', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const upstreamCall = fetchMock.mock.calls.find(([input]) =>
      !String(input).startsWith(baseUrl),
    );
    expect(upstreamCall).toBeDefined();
    const body = JSON.parse(String((upstreamCall![1] as FetchInit)?.body));
    expect(body.tool_choice).toBe('auto');
    expect(Array.isArray(body.tools)).toBe(true);
    expect(body.tools[0]).toMatchObject({
      type: 'function',
      function: { name: 'generate_image' },
    });
  });

  it.skipIf(isNimiApp)('routes AIHubMix to /v1/chat/completions with tools + APP-Code header', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    await realFetch(`${baseUrl}/api/proxy/aihubmix/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://aihubmix.com/v1',
        apiKey: 'ah-test',
        projectId: 'test-project',
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const upstreamCall = fetchMock.mock.calls.find(([input]) =>
      !String(input).startsWith(baseUrl),
    );
    expect(upstreamCall).toBeDefined();
    expect(String(upstreamCall![0])).toBe('https://aihubmix.com/v1/chat/completions');
    const init = upstreamCall![1] as FetchInit;
    const body = JSON.parse(String(init?.body));
    expect(body.tools[0]).toMatchObject({
      type: 'function',
      function: { name: 'generate_image' },
    });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer ah-test');
    // APP-Code is injected only when the fixed code is configured; the test
    // stays green either way so an unfilled integrator constant doesn't fail CI.
    if (AIHUBMIX_APP_CODE) {
      expect(headers['APP-Code']).toBe(AIHUBMIX_APP_CODE);
    }
  });

  it.skipIf(isNimiApp)('routes AIHubMix claude* models to the Anthropic /v1/messages wire', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    await realFetch(`${baseUrl}/api/proxy/aihubmix/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://aihubmix.com/v1',
        apiKey: 'ah-test',
        projectId: 'test-project',
        model: 'claude-opus-4-8',
        systemPrompt: 'be brief',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const upstreamCall = fetchMock.mock.calls.find(([input]) =>
      !String(input).startsWith(baseUrl),
    );
    expect(upstreamCall).toBeDefined();
    // Anthropic native endpoint on the AIHubMix origin, not /v1/chat/completions.
    expect(String(upstreamCall![0])).toBe('https://aihubmix.com/v1/messages');
    const init = upstreamCall![1] as FetchInit;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-api-key']).toBe('ah-test');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(String(init?.body));
    expect(body.system).toBe('be brief'); // Anthropic-shaped (not OpenAI messages[system])
    // Media tools are now injected on the claude route too, in the Anthropic
    // `input_schema` shape, so an aihubmix claude chat model can run the same
    // in-chat generate_image/video/speech tool loop the OpenAI family has.
    expect(Array.isArray(body.tools)).toBe(true);
    expect(body.tools.map((t: any) => t.name)).toContain('generate_image');
    expect(body.tools[0]).toHaveProperty('input_schema');
    expect(body.tool_choice).toEqual({ type: 'auto' });
    if (AIHUBMIX_APP_CODE) {
      expect(headers['APP-Code']).toBe(AIHUBMIX_APP_CODE);
    }
  });

  it.skipIf(isNimiApp)('routes AIHubMix gemini* models to the Gemini streamGenerateContent wire', async () => {
    const fetchMock = vi.fn((input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return Promise.resolve(sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}',
        '',
      ].join('\n')));
    });
    vi.stubGlobal('fetch', fetchMock);

    await realFetch(`${baseUrl}/api/proxy/aihubmix/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://aihubmix.com/v1',
        apiKey: 'ah-test',
        projectId: 'test-project',
        model: 'gemini-2.0-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    const upstreamCall = fetchMock.mock.calls.find(([input]) =>
      !String(input).startsWith(baseUrl),
    );
    expect(upstreamCall).toBeDefined();
    // Gemini native endpoint under the /gemini sub-path of the AIHubMix origin.
    expect(String(upstreamCall![0])).toBe(
      'https://aihubmix.com/gemini/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse',
    );
    const init = upstreamCall![1] as FetchInit;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('ah-test');
    const body = JSON.parse(String(init?.body));
    expect(Array.isArray(body.contents)).toBe(true); // Gemini-shaped
    // functionDeclarations injected so gemini chat models get media tools too.
    expect(Array.isArray(body.tools)).toBe(true);
    expect(
      body.tools[0].functionDeclarations.map((f: any) => f.name),
    ).toContain('generate_image');
    if (AIHUBMIX_APP_CODE) {
      expect(headers['APP-Code']).toBe(AIHUBMIX_APP_CODE);
    }
  });

  // The old gateway owned follow-up rounds, tool-message formatting and
  // per-stream loop limits. The remaining executors handle one tool call.
  it.skipIf(isNimiApp)('runs the BYOK media tool loop on the AIHubMix claude (Anthropic) route', async () => {
    const upstreamMsgBodies: any[] = [];
    let msgCallIndex = 0;
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);

      // generate_image tool → OpenAI images endpoint on the AIHubMix origin.
      if (url === 'https://aihubmix.com/v1/images/generations') {
        return new Response(
          JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgo=' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // Anthropic native chat wire.
      if (url === 'https://aihubmix.com/v1/messages') {
        upstreamMsgBodies.push(JSON.parse(String(init?.body || '{}')));
        msgCallIndex++;
        if (msgCallIndex === 1) {
          // First turn: a tool_use content block, then stop_reason=tool_use.
          return sseResponse([
            'event: content_block_start',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"generate_image"}}',
            '',
            'event: content_block_delta',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"prompt\\":\\"a cat\\"}"}}',
            '',
            'event: content_block_stop',
            'data: {"type":"content_block_stop","index":0}',
            '',
            'event: message_delta',
            'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
            '',
            'event: message_stop',
            'data: {"type":"message_stop"}',
            '',
          ].join('\n'));
        }
        // Second turn: model summarises with text.
        return sseResponse([
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Here is your cat"}}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n'));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/aihubmix/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://aihubmix.com/v1',
        apiKey: 'ah-test',
        projectId: 'test-project',
        model: 'claude-opus-4-8',
        messages: [{ role: 'user', content: 'draw a cat' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('event: delta');
    expect(body).toContain('Here is your cat');
    expect(body).toContain('event: end');

    // Two /v1/messages turns: tool_use → tool_result → text.
    expect(upstreamMsgBodies).toHaveLength(2);
    expect(upstreamMsgBodies[0].tools.map((t: any) => t.name)).toContain('generate_image');
    // Second turn threads the assistant tool_use + a user tool_result block.
    const secondMessages = upstreamMsgBodies[1].messages;
    const assistantTurn = secondMessages.find((m: any) => m.role === 'assistant');
    expect(assistantTurn.content[0]).toMatchObject({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'generate_image',
    });
    const toolResultTurn = secondMessages.find(
      (m: any) =>
        m.role === 'user' && Array.isArray(m.content) && m.content[0]?.type === 'tool_result',
    );
    expect(toolResultTurn.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_1',
    });
    expect(toolResultTurn.content[0].content).toMatch(
      /Image generated successfully\. URL: \/api\/projects\/test-project\/files\/byok-[a-z0-9-]+\.png/,
    );
  });

  it.skipIf(isNimiApp)('runs the BYOK media tool loop on the AIHubMix gemini route', async () => {
    const upstreamBodies: any[] = [];
    let callIndex = 0;
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);

      if (url === 'https://aihubmix.com/v1/images/generations') {
        return new Response(
          JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgo=' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.startsWith('https://aihubmix.com/gemini/')) {
        upstreamBodies.push(JSON.parse(String(init?.body || '{}')));
        callIndex++;
        if (callIndex === 1) {
          // First turn: a functionCall part (arrives whole in one chunk). Gemini
          // 3.x attaches a thoughtSignature to the part; it MUST be echoed back
          // verbatim in the model turn or the follow-up request 400s.
          return sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"generate_image","args":{"prompt":"a dog"}},"thoughtSignature":"sig-xyz"}]}}]}',
            '',
          ].join('\n'));
        }
        // Second turn: text.
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Here is your dog"}]}}]}',
          '',
        ].join('\n'));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/aihubmix/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://aihubmix.com/v1',
        apiKey: 'ah-test',
        projectId: 'test-project',
        model: 'gemini-2.0-flash',
        messages: [{ role: 'user', content: 'draw a dog' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Here is your dog');
    expect(body).toContain('event: end');

    expect(upstreamBodies).toHaveLength(2);
    expect(
      upstreamBodies[0].tools[0].functionDeclarations.map((f: any) => f.name),
    ).toContain('generate_image');
    // Second turn threads the model functionCall + a user functionResponse.
    const contents = upstreamBodies[1].contents;
    const modelTurn = contents.find(
      (c: any) => c.role === 'model' && c.parts?.[0]?.functionCall,
    );
    expect(modelTurn.parts[0].functionCall).toMatchObject({ name: 'generate_image' });
    // The thoughtSignature is echoed back verbatim (Gemini 3.x requirement).
    expect(modelTurn.parts[0].thoughtSignature).toBe('sig-xyz');
    const responseTurn = contents.find((c: any) => c.parts?.[0]?.functionResponse);
    expect(responseTurn.parts[0].functionResponse.name).toBe('generate_image');
    expect(responseTurn.parts[0].functionResponse.response.result).toMatch(
      /Image generated successfully\. URL: \/api\/projects\/test-project\/files\/byok-[a-z0-9-]+\.png/,
    );
  });

  it.skipIf(isNimiApp)('runs the BYOK image tool loop end-to-end', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const upstreamChatBodies: any[] = [];
    let chatCallIndex = 0;

    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);

      if (url.startsWith(baseUrl)) return realFetch(input, init);

      // SenseAudio image generation
      if (url === 'https://api.senseaudio.cn/v1/image/sync') {
        return new Response(
          JSON.stringify({
            url: 'https://93.184.216.34/cat.png',
            base_resp: { status_code: 0, status_msg: 'success' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // Image bytes download (initiated by the tool, not via the proxy)
      if (url === 'https://93.184.216.34/cat.png') {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }

      // Upstream chat completions — capture bodies, return different SSE per call
      if (url === 'https://api.senseaudio.cn/v1/chat/completions') {
        upstreamChatBodies.push(JSON.parse(String(init?.body || '{}')));
        chatCallIndex++;
        if (chatCallIndex === 1) {
          // First turn: model decides to call generate_image
          return sseResponse([
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"generate_image","arguments":"{\\"prompt\\":\\"a cat\\"}"}}]},"finish_reason":null}]}',
            '',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n'));
        }
        // Second turn: model summarises with image embedded in markdown
        return sseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Here is your cat: "}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{"content":"![cat](generated)"}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'));
      }

      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'draw a cat' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();

    // Final assistant text streams through to the client
    expect(body).toContain('event: delta');
    expect(body).toContain('Here is your cat');
    expect(body).toContain('![cat](generated)');
    expect(body).toContain('event: end');

    // Two upstream chat completions calls happened (loop ran exactly once)
    expect(upstreamChatBodies).toHaveLength(2);

    // Second upstream call includes assistant{tool_calls} + tool{result}
    const secondMessages = upstreamChatBodies[1].messages;
    expect(secondMessages).toHaveLength(3);
    expect(secondMessages[0]).toEqual({ role: 'user', content: 'draw a cat' });
    expect(secondMessages[1]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_abc',
          type: 'function',
          function: {
            name: 'generate_image',
            arguments: '{"prompt":"a cat"}',
          },
        },
      ],
    });
    expect(secondMessages[2]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_abc',
      content: expect.stringMatching(
        /Image generated successfully\. URL: \/api\/projects\/test-project\/files\/byok-[a-z0-9-]+\.png/,
      ),
    });
  });

  it.skipIf(isNimiApp)('feeds a tool error message back to the model when generate_image fails', async () => {
    const upstreamChatBodies: any[] = [];
    let chatCallIndex = 0;
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://api.senseaudio.cn/v1/image/sync') {
        return new Response(
          JSON.stringify({ error_message: 'sensitive_content_blocked' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://api.senseaudio.cn/v1/chat/completions') {
        upstreamChatBodies.push(JSON.parse(String(init?.body || '{}')));
        chatCallIndex++;
        if (chatCallIndex === 1) {
          return sseResponse([
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_err","type":"function","function":{"name":"generate_image","arguments":"{\\"prompt\\":\\"...\\"}"}}]},"finish_reason":null}]}',
            '',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n'));
        }
        return sseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"Sorry, that one was blocked."}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'draw something blocked' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Sorry, that one was blocked');

    expect(upstreamChatBodies).toHaveLength(2);
    const toolMsg = upstreamChatBodies[1].messages[2];
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('call_err');
    expect(toolMsg.content).toMatch(/Image generation failed/);
    expect(toolMsg.content).toMatch(/sensitive_content_blocked/);
  });

  it.skipIf(isNimiApp)('feeds speech-specific tool error copy when generate_speech arguments are malformed', async () => {
    const upstreamChatBodies: any[] = [];
    let chatCallIndex = 0;
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://api.senseaudio.cn/v1/chat/completions') {
        upstreamChatBodies.push(JSON.parse(String(init?.body || '{}')));
        chatCallIndex++;
        if (chatCallIndex === 1) {
          return sseResponse([
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_speech_bad_args","type":"function","function":{"name":"generate_speech","arguments":"{\\"text\\":"}}]},"finish_reason":null}]}',
            '',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n'));
        }
        return sseResponse([
          'data: {"choices":[{"index":0,"delta":{"content":"I need a valid script before generating speech."}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'make a voiceover' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('I need a valid script before generating speech.');

    expect(upstreamChatBodies).toHaveLength(2);
    const toolMsg = upstreamChatBodies[1].messages[2];
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('call_speech_bad_args');
    expect(toolMsg.content).toMatch(/Speech generation failed/);
    expect(toolMsg.content).toMatch(/tool arguments were not valid JSON/);
    expect(toolMsg.content).not.toMatch(/Image generation failed/);
  });

  it.skipIf(isNimiApp)('bounds the BYOK tool loop at MAX_BYOK_TOOL_LOOPS=3', async () => {
    let chatCallIndex = 0;
    const fetchMock = vi.fn(async (input: FetchInput, init?: FetchInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://api.senseaudio.cn/v1/image/sync') {
        return new Response(
          JSON.stringify({ url: 'https://93.184.216.34/x.png' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://93.184.216.34/x.png') {
        return new Response(Buffer.from([0x89, 0x50]), { status: 200 });
      }
      if (url === 'https://api.senseaudio.cn/v1/chat/completions') {
        chatCallIndex++;
        // Always return tool_calls — the model never returns text
        return sseResponse([
          `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_${chatCallIndex}","type":"function","function":{"name":"generate_image","arguments":"{\\"prompt\\":\\"x\\"}"}}]},"finish_reason":null}]}`,
          '',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await realFetch(`${baseUrl}/api/proxy/senseaudio/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.senseaudio.cn',
        apiKey: 'sa-test',
        projectId: 'test-project',
        model: 'senseaudio-s2',
        messages: [{ role: 'user', content: 'infinite' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('event: end');
    // Loop ran exactly MAX_BYOK_TOOL_LOOPS times before bailing.
    expect(chatCallIndex).toBe(3);
  });

  it('writes the generated image into the project folder and serves it via /api/projects/:id/files/*', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x59]);

    const createResponse = await realFetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'test-project', name: 'Proxy route fixture' }),
    });
    expect(createResponse.status).toBe(200);

    const fetchMock = vi.fn(async (input: FetchInput) => {
      const url = String(input);
      if (url === 'https://api.senseaudio.cn/v1/image/sync') {
        return new Response(
          JSON.stringify({ url: 'https://93.184.216.34/served.png' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://93.184.216.34/served.png') {
        return new Response(pngBytes, { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const image = await executeGenerateImage({ prompt: 's' }, imageContext);
    expect(image.ok).toBe(true);
    expect(image.url).toMatch(/^\/api\/projects\/test-project\/files\/byok-[a-z0-9-]+\.png$/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The URL the tool emits is relative — same-origin via Next.js
    // rewrite in production, hits this test server directly here.
    // We GET the captured URL through the standard project file route
    // and assert the bytes come back. This proves both halves:
    // (1) the image landed in <projectsRoot>/<projectId>/ as expected
    // (so listFiles / FileViewer / archive will find it), and
    // (2) /api/projects/:id/files/* serves it without needing any
    //     byok-specific route.
    const imgRes = await realFetch(`${baseUrl}${image.url!}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toMatch(/^image\/png/);
    const served = Buffer.from(await imgRes.arrayBuffer());
    expect(served.equals(pngBytes)).toBe(true);
  });

  it('reports the provider error when the image tool receives blocked content', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      error_message: 'sensitive_content_blocked',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await executeGenerateImage({ prompt: '...' }, {
      ...imageContext,
      projectId: 'blocked-image',
      upstreamBaseUrl: '',
    });
    expect(fetchMock).toHaveBeenCalledWith('https://api.senseaudio.cn/v1/image/sync', expect.anything());
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('sensitive_content_blocked') });
  });

  it.each(['', '../etc/passwd'])('rejects invalid image tool projectId %j before fetching', async (projectId) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeGenerateImage({ prompt: 'test' }, {
      ...imageContext,
      projectId,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('invalid projectId') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Only the upstream fallback gateway translated plugin context into a
  // PLUGIN_REQUIRES_DAEMON conflict. Nimi rejects the entire endpoint.
  describe('API fallback rejects plugin runs', () => {
    const proxies = [
      '/api/proxy/anthropic/stream',
      '/api/proxy/openai/stream',
      '/api/proxy/azure/stream',
      '/api/proxy/google/stream',
      '/api/proxy/senseaudio/stream',
    ];

    for (const path of proxies) {
      it.skipIf(isNimiApp)(`rejects pluginId on ${path} with 409 PLUGIN_REQUIRES_DAEMON`, async () => {
        const res = await realFetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
            model: 'gpt-test',
            messages: [{ role: 'user', content: 'hello' }],
            pluginId: 'sample-plugin',
          }),
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error?: { code?: string } };
        expect(body?.error?.code).toBe('PLUGIN_REQUIRES_DAEMON');
      });

      it.skipIf(isNimiApp)(`rejects appliedPluginSnapshotId on ${path}`, async () => {
        const res = await realFetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
            model: 'gpt-test',
            messages: [{ role: 'user', content: 'hello' }],
            appliedPluginSnapshotId: '00000000-0000-0000-0000-000000000000',
          }),
        });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error?: { code?: string } };
        expect(body?.error?.code).toBe('PLUGIN_REQUIRES_DAEMON');
      });
    }
  });

  // Verify the signal on the actual transport and tool request. Socket
  // disconnect handling was specific to the removed streaming proxy.
  it('passes the caller cancellation signal to the provider request', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      controller.abort(new Error('request cancelled'));
      init?.signal?.throwIfAborted();
      return new Response();
    });

    await expect(callFinalizeProviderWithRetry({
      ...finalizeInput,
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      signal: controller.signal,
      fetchImpl: fetchMock,
    })).rejects.toThrow('request cancelled');
    expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes the caller cancellation signal to the BYOK tool request', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      controller.abort(new Error('tool cancelled'));
      init?.signal?.throwIfAborted();
      return new Response();
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(executeGenerateImage({ prompt: 'test' }, {
      ...imageContext,
      projectId: 'cancelled-image',
      requestInit: { signal: controller.signal },
    })).resolves.toEqual({ ok: false, error: 'tool cancelled' });
    expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}
