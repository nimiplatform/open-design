import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import type { NimiLocalAppScenarioJobSpec } from '@nimiplatform/sdk/app';

export type DesignMediaInput = {
  surface: 'image' | 'video' | 'audio'; prompt: string; audioKind?: 'sfx' | 'music' | 'speech';
  refs: { base64: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }[];
  duration?: number; length?: number; aspect?: string; quality?: string; resolution?: string;
  voice?: string; language?: string; promptInfluence?: number; loop?: boolean;
};

export async function generateDesignMedia(services: NimiElectronAppBusinessServices, input: DesignMediaInput, signal: AbortSignal) {
  const refs: string[] = [];
  for (const image of input.refs) {
    signal.throwIfAborted();
    const artifact = await services.ai.artifacts.upload({ bytes: Buffer.from(image.base64, 'base64'), mimeType: image.mime });
    refs.push(artifact.artifactId);
  }
  signal.throwIfAborted();
  let spec: NimiLocalAppScenarioJobSpec;
  if (input.surface === 'image') {
    spec = { type: 'image-generate', prompt: input.prompt, negativePrompt: '', n: 1, size: input.resolution || '', aspectRatio: input.aspect || '',
      quality: input.quality || '', style: '', referenceImages: [], ...(refs.length > 1 ? { referenceImageArtifactIds: refs } : {}), referenceImageArtifactId: refs.length === 1 ? refs[0]! : '', mask: '', responseFormat: '' };
  } else if (input.surface === 'video') {
    spec = { type: 'video-generate', prompt: input.prompt, negativePrompt: '', mode: refs.length === 0 ? 't2v' : refs.length === 1 ? 'i2v-first-frame' : 'i2v-reference',
      content: [{ type: 'text', role: 'prompt', text: input.prompt }, ...refs.map(artifactId => ({ type: 'artifact-ref' as const, role: refs.length === 1 ? 'first-frame' as const : 'reference-image' as const, artifactId }))],
      options: { ratio: input.aspect || '', resolution: input.resolution || '', durationSec: input.length ?? input.duration } };
  } else if (input.audioKind === 'speech') {
    spec = { type: 'speech-synthesize', text: input.prompt, language: input.language || '', audioFormat: '', emotion: '', timingMode: 'none',
      voiceRef: input.voice ? { type: 'preset', id: input.voice } : null, voiceRenderHints: null };
  } else if (input.audioKind === 'sfx') {
    spec = { type: 'sound-effect-generate', prompt: input.prompt, durationSeconds: input.duration, promptInfluence: input.promptInfluence, loop: input.loop };
  } else if (input.surface === 'audio') {
    spec = { type: 'music-generate', prompt: input.prompt, lyrics: '', durationSeconds: input.duration };
  } else throw new Error('Unsupported media type');

  const submitted = await services.ai.scenarioJobs.submit(spec);
  const id = submitted.job.jobId;
  const cancel = () => { void services.ai.scenarioJobs.cancel(id, 'Design task canceled').catch(() => undefined); };
  if (signal.aborted) { cancel(); signal.throwIfAborted(); }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const updates = await services.ai.scenarioJobs.subscribe(id);
    try {
      let job = (await services.ai.scenarioJobs.get(id)).job;
      for await (const event of (async function* () {
        yield job;
        for await (const update of updates) yield update.job;
      })()) {
        signal.throwIfAborted();
        job = event;
        if (job.status === 'completed') {
          const artifact = job.artifacts.find(a => a.mimeType.startsWith(input.surface + '/'));
          if (!artifact) throw new Error('Generated project media has no matching artifact.');
          const result = await services.ai.artifacts.read(artifact.artifactId);
          signal.throwIfAborted();
          return { base64: Buffer.from(result.bytes).toString('base64'), mime: result.mimeType };
        }
        if (['failed', 'timeout', 'canceled'].includes(job.status)) throw new Error(job.reasonDetail || job.reasonCode || job.status);
      }
      throw new Error('Media observation ended before completion.');
    } finally { await updates.cancel(); }
  } finally { signal.removeEventListener('abort', cancel); }
}
