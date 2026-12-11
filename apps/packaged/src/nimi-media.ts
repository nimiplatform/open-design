import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import { createNimiLocalAppRuntimeScenarioJobClient, type NimiLocalAppScenarioJobSpec } from '@nimiplatform/sdk/app';
import { observeNimiRuntimeScenarioJob } from '@nimiplatform/sdk/runtime';
import { ScenarioType } from '@nimiplatform/sdk/runtime/generated';

export type DesignMediaInput = {
  surface: 'image' | 'video' | 'audio'; prompt: string; audioKind?: 'sfx' | 'music' | 'speech';
  refs: { base64: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }[];
  duration?: number; length?: number; aspect?: string; quality?: string; resolution?: string;
  voice?: string; language?: string; promptInfluence?: number; loop?: boolean;
};

export async function generateDesignMedia(services: NimiElectronAppBusinessServices, input: DesignMediaInput, signal: AbortSignal, submissionId: string) {
  const refs: string[] = [];
  for (const image of input.refs) {
    signal.throwIfAborted();
    const artifact = await services.ai.artifacts.uploadStream({ body: Buffer.from(image.base64, 'base64'), mimeType: image.mime, signal });
    refs.push(artifact.artifactId);
  }
  signal.throwIfAborted();
  let spec: NimiLocalAppScenarioJobSpec;
  let slotId: 'image' | 'video' | 'speech' | 'sfx' | 'music';
  if (input.surface === 'image') {
    slotId = 'image';
    spec = {
      type: 'image-generate',
      prompt: input.prompt,
      negativePrompt: '',
      n: 1,
      size: input.resolution || '',
      aspectRatio: input.aspect || '',
      quality: input.quality || '',
      style: '',
      ...(refs.length > 0 ? { inputs: refs.map((artifactId) => ({ role: 'reference' as const, ref: { artifactId }, mediaKind: 'image' as const })) } : {}),
    };
  } else if (input.surface === 'video') {
    slotId = 'video';
    spec = {
      type: 'video-generate',
      prompt: input.prompt,
      negativePrompt: '',
      mode: refs.length === 0 ? 't2v' : refs.length === 1 ? 'i2v-first-frame' : 'i2v-reference',
      inputs: refs.map((artifactId) => ({
        role: refs.length === 1 ? 'first_frame' as const : 'reference' as const,
        ref: { artifactId },
        mediaKind: 'image' as const,
      })),
      options: {
        ratio: input.aspect || '',
        resolution: input.resolution || '',
        durationSeconds: input.length ?? input.duration,
      },
    };
  } else if (input.audioKind === 'speech') {
    slotId = 'speech';
    spec = {
      type: 'speech-synthesize',
      text: input.prompt,
      language: input.language || '',
      audioFormat: '',
      emotion: '',
      timingMode: 'none',
      voiceRef: input.voice ? { type: 'preset', id: input.voice } : null,
      voiceRenderHints: null,
    };
  } else if (input.audioKind === 'sfx') {
    slotId = 'sfx';
    spec = {
      type: 'sound-effect-generate',
      prompt: input.prompt,
      durationSeconds: input.duration,
      promptInfluence: input.promptInfluence,
      loop: input.loop,
    };
  } else if (input.surface === 'audio') {
    slotId = 'music';
    spec = {
      type: 'music-generate',
      prompt: input.prompt,
      lyrics: '',
      durationSeconds: input.duration,
    };
  } else throw new Error('Unsupported media type');

  const scenarioTypes = {
    'image-generate': ScenarioType.IMAGE_GENERATE,
    'video-generate': ScenarioType.VIDEO_GENERATE,
    'speech-synthesize': ScenarioType.SPEECH_SYNTHESIZE,
    'music-generate': ScenarioType.MUSIC_GENERATE,
    'sound-effect-generate': ScenarioType.SOUND_EFFECT_GENERATE,
  } as const;
  const submitted = await services.ai.scenarioJobs.submit(spec, {
    clientSubmissionId: submissionId,
    selection: { slotId },
  });
  // The SDK observes the admitted job using both events and Get. Get also
  // advances acquisition of native-provider results after the first receipt.
  const result = await observeNimiRuntimeScenarioJob({
    ai: createNimiLocalAppRuntimeScenarioJobClient(services.ai),
    jobId: submitted.job.jobId,
    scenarioType: scenarioTypes[spec.type],
    signal,
    cancelSignal: signal,
    abortReason: 'OpenDesign task canceled',
  });
  signal.throwIfAborted();
  const artifact = result.artifacts.find(item => item.mimeType.startsWith(input.surface + '/'));
  if (!artifact) throw new Error('Generated project media has no matching artifact.');
  const media = await services.ai.artifacts.read(artifact.artifactId);
  signal.throwIfAborted();
  return { base64: Buffer.from(media.bytes).toString('base64'), mime: media.mimeType };
}
