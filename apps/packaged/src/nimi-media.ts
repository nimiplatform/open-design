import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import type { NimiAIConfigSnapshot, NimiImageCapabilityProfile } from '@nimiplatform/sdk/ai';
import { createNimiLocalAppRuntimeScenarioJobClient, type NimiLocalAppImageGenerateSpec, type NimiLocalAppScenarioJobSpec } from '@nimiplatform/sdk/app';
import { observeNimiRuntimeScenarioJob } from '@nimiplatform/sdk/runtime';
import { ScenarioType } from '@nimiplatform/sdk/runtime/generated';

export type DesignMediaInput = {
  surface: 'image' | 'video' | 'audio'; prompt: string; audioKind?: 'sfx' | 'music' | 'speech';
  refs: { base64: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }[];
  duration?: number; length?: number; aspect?: string; quality?: string; resolution?: string;
  negativePrompt?: string; style?: string; outputFormat?: string;
  voice?: string; language?: string; promptInfluence?: number; loop?: boolean;
};

type ImageOutputFormat = Exclude<NonNullable<NimiLocalAppImageGenerateSpec['outputFormat']>, ''>;
const IMAGE_OUTPUT_FORMATS = new Set<ImageOutputFormat>(['png', 'jpeg', 'webp', 'gif', 'svg']);
const PIXEL_SIZE_RE = /^(\d+)x(\d+)$/i;
const ASPECT_RATIO_RE = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/;
const TARGET_IMAGE_AREA = 1024 * 1024;

type ResolvedImageCapability = {
  imageCaps: NimiImageCapabilityProfile | null;
  isLocal: boolean;
  isExternal: boolean;
};

function resolveImageCapability(snapshot: NimiAIConfigSnapshot | null | undefined): ResolvedImageCapability {
  const selection =
    snapshot?.effectiveSelections?.find((s) => s.capabilityContract === 'image.generate')
    ?? snapshot?.effectiveSelections?.[0];
  if (!selection) return { imageCaps: null, isLocal: false, isExternal: false };
  const profile =
    selection.capabilityProfile
    ?? (selection.resource?.oneofKind === 'local'
      ? selection.resource.local.capabilityProfile
      : selection.resource?.oneofKind === 'cloud'
        ? selection.resource.cloud.target.capabilityProfile
        : selection.resource?.oneofKind === 'external'
          ? selection.resource.external.target.capabilityProfile
          : undefined);
  return {
    imageCaps: profile?.detail?.oneofKind === 'image' ? profile.detail.image : null,
    isLocal: selection.resource?.oneofKind === 'local',
    isExternal: selection.resource?.oneofKind === 'external',
  };
}

function parsePixelSize(value: string): { width: number; height: number } | null {
  const match = PIXEL_SIZE_RE.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

function isLocalPixelSize(value: string): boolean {
  const parsed = parsePixelSize(value);
  return (
    parsed !== null
    && parsed.width >= 64
    && parsed.width <= 4096
    && parsed.width % 8 === 0
    && parsed.height >= 64
    && parsed.height <= 4096
    && parsed.height % 8 === 0
  );
}

function parseAspectRatio(value: string): number | null {
  const match = ASPECT_RATIO_RE.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? width / height
    : null;
}

function pickClosestPixelSize(supportedSizes: readonly string[], targetRatio: number): string {
  let best = '';
  let bestRatioDiff = Number.POSITIVE_INFINITY;
  let bestAreaDiff = Number.POSITIVE_INFINITY;
  for (const entry of supportedSizes) {
    const parsed = parsePixelSize(entry);
    if (!parsed) continue;
    const ratioDiff = Math.abs(Math.log((parsed.width / parsed.height) / targetRatio));
    const areaDiff = Math.abs(parsed.width * parsed.height - TARGET_IMAGE_AREA);
    if (
      ratioDiff < bestRatioDiff - 1e-6
      || (Math.abs(ratioDiff - bestRatioDiff) <= 1e-6 && areaDiff < bestAreaDiff)
    ) {
      best = `${parsed.width}x${parsed.height}`;
      bestRatioDiff = ratioDiff;
      bestAreaDiff = areaDiff;
    }
  }
  return best;
}

function aspectToAlignedSize(targetRatio: number): string {
  const align64 = (px: number) => Math.max(64, Math.min(4096, Math.round(px / 64) * 64));
  const width = align64(Math.sqrt(TARGET_IMAGE_AREA * targetRatio));
  const height = align64(Math.sqrt(TARGET_IMAGE_AREA / targetRatio));
  return `${width}x${height}`;
}

function normalizeImageOutputFormat(value: string | undefined): ImageOutputFormat | '' {
  const lower = (value ?? '').trim().toLowerCase();
  if (!lower) return '';
  const canonical = lower === 'jpg' ? 'jpeg' : lower;
  return IMAGE_OUTPUT_FORMATS.has(canonical as ImageOutputFormat) ? (canonical as ImageOutputFormat) : '';
}

function resolveRequestedSize(
  requestedSize: string,
  supportedSizes: readonly string[],
  isLocal: boolean,
  isExternal: boolean,
): string {
  if (!requestedSize) return '';
  if (supportedSizes.length > 0) {
    const exact = supportedSizes.find((entry) => entry.toLowerCase() === requestedSize.toLowerCase());
    if (exact) return exact;
    const parsed = parsePixelSize(requestedSize);
    return parsed ? pickClosestPixelSize(supportedSizes, parsed.width / parsed.height) : '';
  }
  if (isLocal || isExternal) {
    const parsed = parsePixelSize(requestedSize);
    return parsed && isLocalPixelSize(requestedSize) ? `${parsed.width}x${parsed.height}` : '';
  }
  return requestedSize;
}

async function buildImageGenerateSpec(
  services: NimiElectronAppBusinessServices,
  input: DesignMediaInput,
  refs: readonly string[],
  signal: AbortSignal,
): Promise<NimiLocalAppImageGenerateSpec> {
  const requestedSize = (input.resolution ?? '').trim();
  const requestedAspect = (input.aspect ?? '').trim();
  const requestedQuality = (input.quality ?? '').trim();
  const requestedStyle = (input.style ?? '').trim();
  const requestedNegativePrompt = (input.negativePrompt ?? '').trim();
  const requestedOutputFormat = normalizeImageOutputFormat(input.outputFormat);
  const hasOptions = Boolean(
    requestedSize
    || requestedAspect
    || requestedQuality
    || requestedStyle
    || requestedNegativePrompt
    || requestedOutputFormat,
  );

  let capability: ResolvedImageCapability = { imageCaps: null, isLocal: false, isExternal: false };
  if (hasOptions && typeof services.aiConfig?.get === 'function') {
    try {
      capability = resolveImageCapability(await services.aiConfig.get({ slotId: 'image' }));
    } catch {
      // Best-effort profile lookup; fall back to conservative option negotiation.
    }
    signal.throwIfAborted();
  }

  const { imageCaps, isLocal, isExternal } = capability;
  const supportedAspectRatios = (imageCaps?.supportedAspectRatios ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  const supportedSizes = (imageCaps?.supportedSizes ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);

  let size = resolveRequestedSize(requestedSize, supportedSizes, isLocal, isExternal);
  let aspectRatio = '';
  if (requestedAspect) {
    if (supportedAspectRatios.includes(requestedAspect)) {
      aspectRatio = requestedAspect;
    } else if (!size) {
      const ratio = parseAspectRatio(requestedAspect);
      if (ratio !== null) {
        const closest = pickClosestPixelSize(supportedSizes, ratio);
        if (closest) {
          size = closest;
        } else if (supportedSizes.length === 0 || isLocal) {
          size = aspectToAlignedSize(ratio);
        }
      }
    }
  }

  const disallowQualityStyle = isLocal || isExternal;
  const quality = disallowQualityStyle ? '' : requestedQuality;
  const style = disallowQualityStyle ? '' : requestedStyle;
  const negativePrompt = imageCaps?.supportsNegativePrompt === false ? '' : requestedNegativePrompt;

  let outputFormat: ImageOutputFormat | undefined;
  if (requestedOutputFormat) {
    const supportedFormats = (imageCaps?.supportedOutputFormats ?? [])
      .map((entry) => normalizeImageOutputFormat(entry))
      .filter((entry): entry is ImageOutputFormat => Boolean(entry));
    if (supportedFormats.length > 0) {
      if (supportedFormats.includes(requestedOutputFormat)) outputFormat = requestedOutputFormat;
    } else if (!isLocal || requestedOutputFormat === 'png') {
      outputFormat = requestedOutputFormat;
    }
  }

  return {
    type: 'image-generate',
    prompt: input.prompt,
    negativePrompt,
    n: 1,
    size,
    aspectRatio,
    quality,
    style,
    ...(outputFormat ? { outputFormat } : {}),
    ...(refs.length > 0 ? { inputs: refs.map((artifactId) => ({ role: 'reference' as const, ref: { artifactId }, mediaKind: 'image' as const })) } : {}),
  };
}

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
    spec = await buildImageGenerateSpec(services, input, refs, signal);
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
