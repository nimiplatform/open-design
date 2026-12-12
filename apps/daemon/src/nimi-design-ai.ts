import path from 'node:path';
import { DESIGN_MEDIA_SLOTS, mediaExecutionPolicyForProjectMetadata, type MediaExecutionPolicy, type ProjectMetadata } from '@open-design/contracts';
import { mediaPolicyDenial } from './media/policy.js';
import { designResource, listDesignResources, readDesignResource } from './nimi-design-resources.js';
import { generateNimiProjectMedia } from './media/nimi.js';
import { callDesignHost } from './nimi-host-client.js';
import { listFiles, readProjectFile, resolveProjectDir, writeProjectFile } from './projects.js';
import type { NimiLocalAppTextTurnInput, NimiLocalAppTextTurnItem, NimiLocalAppScenarioExecuteResult } from '@nimiplatform/sdk/app';

type MediaKind = keyof typeof DESIGN_MEDIA_SLOTS;
function mediaKinds(policy: MediaExecutionPolicy, metadata?: ProjectMetadata) {
  // Browser briefs rely on the project selection. A run may narrow it further.
  const project = mediaExecutionPolicyForProjectMetadata(metadata);
  return (Object.keys(DESIGN_MEDIA_SLOTS) as MediaKind[]).filter(kind => {
    const surface = kind === 'image' || kind === 'video' ? kind : 'audio';
    if (surface === 'audio' && project?.allowedSurfaces && metadata?.audioKind && metadata.audioKind !== kind) return false;
    const target = { surface, model: DESIGN_MEDIA_SLOTS[kind].id } as const;
    return !mediaPolicyDenial(policy, target) && !(project && mediaPolicyDenial(project, target));
  });
}

function designTools(kinds: MediaKind[]) {
  const speech = kinds.includes('speech');
  const tools: Array<NonNullable<NimiLocalAppTextTurnInput['tools']>[number]> = [];
  if (speech) tools.push({
    type: 'function', name: 'list_voices', description: 'List preset voices and supported languages for the configured Nimi speech model.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  });
  if (kinds.length) tools.push({
    type: 'function', name: 'generate_media', description: 'Generate media and save it in the project.' + (speech ? ' For narration use a voice ID returned by list_voices.' : ''),
    inputSchema: {
      type: 'object', properties: {
        kind: { type: 'string', enum: kinds }, prompt: { type: 'string' },
        duration: { type: 'number' }, output: { type: 'string' }, loop: { type: 'boolean' }, promptInfluence: { type: 'number', minimum: 0, maximum: 1 },
        image: { type: 'string' }, images: { type: 'array', items: { type: 'string' } },
        aspect: { type: 'string' }, quality: { type: 'string' }, resolution: { type: 'string' },
        voice: { type: 'string' }, language: { type: 'string' },
      }, required: ['kind', 'prompt'], additionalProperties: false,
    },
  });
  return [...tools, ...projectTools];
}

const projectTools: NonNullable<NimiLocalAppTextTurnInput['tools']> = [
  { type: 'function', name: 'list_files', description: 'List project files or a bundled design resource directory. Use offset to continue a long listing.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, additionalProperties: false } },
  { type: 'function', name: 'copy_asset', description: 'Copy a bundled template asset into the project. Use read_file for text you need to inspect.', inputSchema: { type: 'object', properties: { source: { type: 'string' }, destination: { type: 'string' } }, required: ['source','destination'], additionalProperties: false } },
  { type: 'function', name: 'read_file', description: 'Read a UTF-8 project file or a bundled design resource named in the brief.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
  { type: 'function', name: 'write_file', description: 'Create or revise a UTF-8 design source file in this project.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
];

export async function runNimiDesign(input: {
  resourcesRoot?: string;
  mediaExecution: MediaExecutionPolicy;
  onTool?: (event: { type: 'tool_use'; id: string; name: string; input: object } | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean }) => void;
  prompt: string; projectsRoot: string; projectId: string; metadata: Parameters<typeof readProjectFile>[3];
  signal: AbortSignal; onText: (text: string) => void;
}) {
  const kinds = mediaKinds(input.mediaExecution, input.metadata);
  const tools = designTools(kinds);
  const projectDirectory = resolveProjectDir(input.projectsRoot, input.projectId, input.metadata);
  const projectPath = (name: string) => path.isAbsolute(name) ? path.relative(projectDirectory, name) : name;
  let lastFailedTool = '';
  const messages: Array<NimiLocalAppTextTurnInput['messages'][number]> = [
    { role: 'system', text: 'Use the project tools to create or revise the requested design. Inspect existing files before editing. Read the brief’s bundled skills, templates and design systems using read_file or list_files; copy_asset brings a bundled asset into the project. Use project-relative paths for writes. Save the result in the project so it can be previewed and exported.' },
    { role: 'user', text: input.prompt },
  ];
  for (let step = 0; step < 32; step++) {
    const result = await callDesignHost('design.turn', { messages, tools }, input.signal) as NimiLocalAppScenarioExecuteResult;
    input.signal.throwIfAborted();
    if (result.output.type !== 'text-generate') throw new Error('Unexpected Nimi design result');
    const turn = result.output;
    const items: NimiLocalAppTextTurnItem[] = [];
    for (const output of turn.items) {
      items.push({ type: 'output', output });
      if (output.type === 'text') input.onText(output.text);
    }
    if (turn.finishReason === 'stop') return;
    if (turn.finishReason !== 'tool-calls') throw new Error('Design generation ended: ' + turn.finishReason);
    const calls = turn.items.flatMap(item => item.type === 'tool-call' ? [item.toolCall] : []);
    if (!calls.length) throw new Error('Nimi returned no requested project tool');
    for (const call of calls) {
      input.signal.throwIfAborted();
      let answer: string;
      let failed = false;
      try {
        const value: unknown = call.arguments;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid project tool arguments');
        const args = value as Record<string, unknown>;
        const summary = Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'content' && key !== 'prompt'));
        input.onTool?.({ type: 'tool_use', id: call.id, name: call.name, input: summary });
        if (call.name === 'list_voices') {
          if (!kinds.includes('speech')) throw new Error('Speech is not allowed for this run.');
          answer = JSON.stringify(await callDesignHost('voice.options', {}, input.signal));
        } else if (call.name === 'generate_media') {
          const kind = kinds.find(candidate => candidate === args.kind);
          if (!kind) throw new Error('This media type is not allowed for this run.');
          if (typeof args.prompt !== 'string') throw new Error('Invalid media request');
          const result = await generateNimiProjectMedia({
            projectsRoot: input.projectsRoot, projectId: input.projectId, metadata: input.metadata,
            surface: kind === 'image' || kind === 'video' ? kind : 'audio',
            ...(kind === 'music' || kind === 'sfx' || kind === 'speech' ? { audioKind: kind } : {}),
            prompt: args.prompt, ...(typeof args.duration === 'number' ? { duration: args.duration } : {}),
            ...(typeof args.output === 'string' ? { output: args.output } : {}),
            ...(typeof args.image === 'string' ? { image: args.image } : {}),
            ...(typeof args.loop === 'boolean' ? { loop: args.loop } : {}),
            ...(typeof args.promptInfluence === 'number' ? { promptInfluence: args.promptInfluence } : {}),
            ...(typeof args.aspect === 'string' ? { aspect: args.aspect } : {}),
            ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
            ...(typeof args.quality === 'string' ? { quality: args.quality } : {}),
            ...(typeof args.voice === 'string' ? { voice: args.voice } : {}),
            ...(typeof args.language === 'string' ? { language: args.language } : {}),
            ...(Array.isArray(args.images) && args.images.every((item): item is string => typeof item === 'string') ? { images: args.images } : {}),
          }, input.signal);
          answer = result.name;
        } else if (call.name === 'list_files') {
          const requested = typeof args.path === 'string' ? args.path : '';
          const resource = input.resourcesRoot && requested ? await designResource(input.resourcesRoot, requested) : null;
          const names = resource ? await listDesignResources(resource) :
            (await listFiles(input.projectsRoot, input.projectId, { metadata: input.metadata })).map(file => file.name)
              .filter(name => !requested || requested === '.' || name.startsWith(projectPath(requested).replaceAll('\\','/').replace(/\/$/, '') + '/'));
          const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
          answer = JSON.stringify({ names: names.slice(offset, offset + 200), nextOffset: offset + 200 < names.length ? offset + 200 : null });
        } else if (call.name === 'read_file' && typeof args.path === 'string') {
          const resource = input.resourcesRoot ? await designResource(input.resourcesRoot, args.path) : null;
          const bytes = resource ? await readDesignResource(resource, 256 * 1024) :
            (await readProjectFile(input.projectsRoot, input.projectId, projectPath(args.path), input.metadata)).buffer;
          if (bytes.length > 256 * 1024) throw new Error('File exceeds the design context limit');
          answer = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } else if (call.name === 'copy_asset' && typeof args.source === 'string' && typeof args.destination === 'string') {
          const source = input.resourcesRoot ? await designResource(input.resourcesRoot, args.source) : null;
          if (!source) throw new Error('Select a source in a bundled design directory');
          const content = await readDesignResource(source, 32 * 1024 * 1024);
          input.signal.throwIfAborted();
          await writeProjectFile(input.projectsRoot, input.projectId, projectPath(args.destination), content, {}, input.metadata);
          answer = args.destination;
        } else if (call.name === 'write_file' && typeof args.path === 'string' && typeof args.content === 'string') {
          await writeProjectFile(input.projectsRoot, input.projectId, projectPath(args.path), Buffer.from(args.content, 'utf8'), {}, input.metadata);
          answer = args.path;
        } else throw new Error('Unknown project tool or invalid input');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        input.onTool?.({ type: 'tool_result', toolUseId: call.id, content: message, isError: true });
        const failedTool = JSON.stringify([call.name, call.arguments, message]);
        if (call.name === 'generate_media' || call.name === 'list_voices' || input.signal.aborted || lastFailedTool === failedTool) throw error;
        lastFailedTool = failedTool;
        failed = true;
        answer = error instanceof Error ? error.message : String(error);
      }
      if (!failed) {
        lastFailedTool = '';
        // Read results go to the model; avoid duplicating the entire reference file in the visible transcript.
        input.onTool?.({ type: 'tool_result', toolUseId: call.id, content: call.name === 'read_file' ? 'Read file' : answer, isError: false });
      }
      items.push({ type: 'tool-result', toolResult: { toolCallId: call.id, toolName: call.name, result: answer, isError: failed } });
    }
    messages.push({ role: 'assistant', text: '', turnItems: items });
  }
  throw new Error('This design run reached its tool-step limit. You can continue from the saved files.');
}
