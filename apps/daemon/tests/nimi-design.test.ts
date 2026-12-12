import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runNimiDesign } from '../src/nimi-design-ai.js';
import { callDesignHost } from '../src/nimi-host-client.js';
import { generateNimiProjectMedia } from '../src/media/nimi.js';
import { generateMedia } from '../src/media/index.js';
import { DESIGN_MEDIA_SLOTS, HYPERFRAMES_VIDEO_MODEL, type MediaExecutionPolicy, type ProjectMetadata } from '@open-design/contracts';

vi.mock('../src/nimi-host-client.js', () => ({ callDesignHost: vi.fn() }));
const host = vi.mocked(callDesignHost);
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'open-design-work-')); host.mockReset(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('writes an editable UTF-8 file and carries the matching tool result into the next design turn', async () => {
  const controller = new AbortController();
  const call = { type: 'tool-call', toolCall: { name: 'write_file', id: 'one', arguments: { path: 'index.html', content: '<title>听雨</title>' } } };
  host.mockResolvedValueOnce({ output: { type: 'text-generate', finishReason: 'tool-calls', items: [call] } })
    .mockImplementationOnce(async (_op, payload) => {
      expect(payload).toMatchObject({ messages: expect.arrayContaining([{ role: 'assistant', text: '', turnItems: [
        { type: 'output', output: call }, { type: 'tool-result', toolResult: { toolName: 'write_file', toolCallId: 'one', result: 'index.html', isError: false } },
      ] }]) });
      return { output: { type: 'text-generate', finishReason: 'stop', items: [{ type: 'text', text: '邀请函已保存' }] } };
    });
  const text = vi.fn();
  await runNimiDesign({ mediaExecution: { mode: 'enabled' }, prompt: '制作邀请函', projectsRoot: root, projectId: 'design', metadata: undefined, signal: controller.signal, onText: text });
  expect(await readFile(path.join(root, 'design', 'index.html'), 'utf8')).toBe('<title>听雨</title>');
  expect(text).toHaveBeenCalledWith('邀请函已保存');
});

it('drops a late tool call after cancellation without writing a project file', async () => {
  const controller = new AbortController();
  host.mockImplementationOnce(async () => {
    controller.abort();
    return { output: { type: 'text-generate', finishReason: 'tool-calls', items: [{ type: 'tool-call', toolCall: { id: 'late', name: 'write_file', arguments: { path: 'index.html', content: 'late' } } }] } };
  });
  await expect(runNimiDesign({ mediaExecution: { mode: 'enabled' }, prompt: 'edit', projectsRoot: root, projectId: 'design', metadata: undefined, signal: controller.signal, onText: vi.fn() })).rejects.toThrow();
  await expect(readFile(path.join(root, 'design', 'index.html'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('passes sound effect options to its host and propagates failure before file creation', async () => {
  host.mockRejectedValueOnce(new Error('No sound effect model configured'));
  await expect(generateNimiProjectMedia({ projectsRoot: root, projectId: 'design', surface: 'audio', audioKind: 'sfx', prompt: '窗外的雨', duration: 5, loop: true }, new AbortController().signal)).rejects.toThrow('No sound effect model');
  expect(host).toHaveBeenCalledWith('media.generate', expect.objectContaining({ audioKind: 'sfx', duration: 5, loop: true, prompt: '窗外的雨' }), expect.any(AbortSignal));
});

it('reads bundled template instructions and copies an asset into the original project', async () => {
  const resources = path.join(root, 'bundle');
  const template = path.join(resources, 'design-templates', 'rain');
  await mkdir(template, { recursive: true });
  await writeFile(path.join(template, 'SKILL.md'), '每页使用一个标题', 'utf8');
  await writeFile(path.join(template, 'theme.css'), 'body { color: teal; }', 'utf8');
  const use = (id: string, name: string, args: object) => ({ type: 'tool-call', toolCall: { id, name, arguments: args } });
  const items = [
    use('rules', 'read_file', { path: path.join(template, 'SKILL.md') }),
    use('copy', 'copy_asset', { source: 'design-templates/rain/theme.css', destination: 'theme.css' }),
  ];
  host.mockResolvedValueOnce({ output: { type: 'text-generate', finishReason: 'tool-calls', items } })
    .mockImplementationOnce(async (_op, payload) => {
      expect(JSON.stringify(payload)).toContain('每页使用一个标题');
      return { output: { type: 'text-generate', finishReason: 'stop', items: [] } };
    });
  await runNimiDesign({ mediaExecution: { mode: 'enabled' }, prompt: '制作幻灯片', resourcesRoot: resources, projectsRoot: root, projectId: 'deck', metadata: undefined, signal: new AbortController().signal, onText: vi.fn() });
  expect(await readFile(path.join(root, 'deck', 'theme.css'), 'utf8')).toBe('body { color: teal; }');
});

it('stops a repeated failed read without accessing another project', async () => {
  await mkdir(path.join(root, 'private-project'), { recursive: true });
  await writeFile(path.join(root, 'private-project', 'brief.md'), 'PRIVATE');
  const items = [{ type: 'tool-call', toolCall: { id: 'read', name: 'read_file', arguments: { path: '../private-project/brief.md' } } }];
  host.mockResolvedValue({ output: { type: 'text-generate', finishReason: 'tool-calls', items } });
  await expect(runNimiDesign({ mediaExecution: { mode: 'enabled' }, prompt: 'read', projectsRoot: root, projectId: 'deck', metadata: undefined, signal: new AbortController().signal, onText: vi.fn() })).rejects.toThrow();
  expect(host).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(host.mock.calls)).not.toContain('PRIVATE');
});

it.each(['removed-model', DESIGN_MEDIA_SLOTS.video.id])('rejects the wrong image selection %s before submitting a job', async (model) => {
  await expect(generateMedia({
    projectRoot: root, projectsRoot: root, projectId: 'poster', prompt: 'Rain', surface: 'image', model,
  })).rejects.toThrow(/not registered/);
  expect(host).not.toHaveBeenCalled();
});

it('returns the saved design if the conversation preview cannot be recorded', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    host.mockResolvedValueOnce({ mime: 'image/svg+xml', base64: Buffer.from('<svg/>').toString('base64') });
    const result = await generateMedia({
      projectRoot: root, projectsRoot: root, projectId: 'poster', surface: 'image',
      model: DESIGN_MEDIA_SLOTS.image.id, prompt: 'Rain', output: 'rain.png',
      onBytesWritten: () => { throw new Error('Preview unavailable'); },
    });
    expect(result.name).toBe('rain.svg');
    expect(await readFile(path.join(root, 'poster', result.name), 'utf8')).toBe('<svg/>');
    expect(host).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});

const mediaRequests: Array<{
  kind: string; policy: MediaExecutionPolicy; metadata?: ProjectMetadata; allowed: string[];
}> = [
  { kind: 'image', policy: { mode: 'disabled' }, allowed: [] },
  { kind: 'video', policy: { mode: 'enabled', allowedSurfaces: ['image'] }, allowed: ['image'] },
  { kind: 'video', policy: { mode: 'enabled' }, metadata: { kind: 'video', videoModel: HYPERFRAMES_VIDEO_MODEL }, allowed: [] },
  { kind: 'music', policy: { mode: 'enabled' }, metadata: { kind: 'audio', audioKind: 'speech' }, allowed: ['speech'] },
  { kind: 'sfx', policy: { mode: 'enabled', allowedModels: [DESIGN_MEDIA_SLOTS.music.id] }, allowed: ['music'] },
];
it.each(mediaRequests)('only offers the selected media and blocks a disallowed $kind tool call before submission', async ({ kind, policy, metadata, allowed }) => {
  const items = [{ type: 'tool-call', toolCall: { id: 'media', name: 'generate_media', arguments: { kind, prompt: 'rain' } } }];
  host.mockResolvedValueOnce({ output: { type: 'text-generate', finishReason: 'tool-calls', items } });
  await expect(runNimiDesign({
    prompt: 'Draw a cloud', projectsRoot: root, projectId: 'poster', metadata, mediaExecution: policy,
    signal: new AbortController().signal, onText: vi.fn(),
  })).rejects.toThrow(/not allowed/i);
  expect(host).toHaveBeenCalledOnce();
  const { tools } = host.mock.calls[0]![1] as { tools: Array<{ name: string; inputSchema: unknown }> };
  const media = tools.find(tool => tool.name === 'generate_media');
  if (allowed.length) expect(media?.inputSchema).toMatchObject({ properties: { kind: { enum: allowed } } });
  else expect(media).toBeUndefined();
  expect(tools.some(tool => tool.name === 'list_voices')).toBe(allowed.includes('speech'));
});

it('saves the permitted image without a second media request', async () => {
  const items = [{ type: 'tool-call', toolCall: { id: 'draw', name: 'generate_media', arguments: { kind: 'image', prompt: 'rain', output: 'cloud.png' } } }];
  host.mockResolvedValueOnce({ output: { type: 'text-generate', finishReason: 'tool-calls', items } })
    .mockResolvedValueOnce({ mime: 'image/svg+xml', base64: Buffer.from('<svg/>').toString('base64') })
    .mockResolvedValueOnce({ output: { type: 'text-generate', finishReason: 'stop', items: [] } });
  await runNimiDesign({
    prompt: 'Draw a cloud', projectsRoot: root, projectId: 'poster', metadata: { kind: 'image' },
    mediaExecution: { mode: 'enabled', allowedModels: [DESIGN_MEDIA_SLOTS.image.id] },
    signal: new AbortController().signal, onText: vi.fn(),
  });
  expect(host.mock.calls.map(([op]) => op)).toEqual(['design.turn', 'media.generate', 'design.turn']);
  expect(await readFile(path.join(root, 'poster', 'cloud.svg'), 'utf8')).toBe('<svg/>');
});
