import { DESIGN_MEDIA_SLOTS } from '@open-design/contracts';
/**
 * Single source of truth for the media-generation model registry.
 *
 * Both the frontend (NewProjectPanel model pickers, Settings dialog
 * provider list) and the daemon (od media generate dispatcher) consume
 * this registry. When you add a model entry here, the picker shows it,
 * the daemon can dispatch to it, and the Settings dialog knows which
 * API keys are needed.
 *
 * The model catalogue mirrors the breadth of lobehub's model-bank:
 * every image / video model that lobehub natively supports is listed
 * here so the user can pick from the same surface area without us
 * re-implementing every provider's transport. For provider integrations
 * we only ship the two flagship paths today — OpenAI (gpt-image-*) and
 * Volcengine Ark (Seedance 2.0) — the rest fall back to a placeholder
 * with a clear "no provider integration yet" note. The contract the
 * code agent follows is identical regardless.
 *
 * The daemon imports the JS mirror of this file at
 * daemon/media-models.js (kept in sync by review).
 */

import type { AudioKind, MediaAspect } from '../types';

/**
 * Provider identifier — used both as a grouping key in the picker and as
 * the lookup key for API-credentials in `AppConfig.mediaProviders`. New
 * providers must be added to {@link MEDIA_PROVIDERS} below.
 */
export type MediaProviderId =
  | 'nimi'
  | 'openai'
  | 'vela'
  | 'volcengine'
  | 'grok'
  | 'hyperframes'
  | 'nanobanana'
  | 'imagerouter'
  | 'openrouter'
  | 'custom-image'
  | 'comfyui'
  | 'bfl'
  | 'fal'
  | 'replicate'
  | 'google'
  | 'midjourney'
  | 'kling'
  | 'minimax'
  | 'suno'
  | 'udio'
  | 'elevenlabs'
  | 'fishaudio'
  | 'senseaudio'
  | 'aihubmix'
  | 'tavily'
  | 'leonardo'
  | 'stub';

export interface MediaProvider {
  id: MediaProviderId;
  /** Display name shown in Settings + ModelPicker headers. */
  label: string;
  /** Short marketing-style sub-label. */
  hint: string;
  /** Whether the daemon ships a real integration for this provider. */
  integrated: boolean;
  /** Whether the provider needs user-supplied credentials. */
  credentialsRequired?: boolean;
  /** Whether the provider should appear in Settings -> Media. */
  settingsVisible?: boolean;
  /** Default base URL the daemon hits when no override is configured. */
  defaultBaseUrl?: string;
  /** Documentation URL for getting an API key. */
  docsUrl?: string;
  /** Whether Settings should expose a custom model override field. */
  supportsCustomModel?: boolean;
  /** Placeholder text for custom model override fields in Settings. */
  customModelPlaceholder?: string;
}

/**
 * Catalogue of providers. The Settings dialog renders one section per
 * entry; the new-project model picker uses {@link integrated} to flag
 * cards that will silently fall back to a stub if the user hasn't
 * configured a key.
 */
export const MEDIA_PROVIDERS: MediaProvider[] = [
  { id: 'nimi', label: 'Nimi', hint: 'Nimi AI', integrated: true, credentialsRequired: false, settingsVisible: false },
  { id: 'hyperframes', label: 'HyperFrames', hint: 'Local HTML to MP4', integrated: true, credentialsRequired: false, settingsVisible: false },
  { id: 'tavily', label: 'Tavily Search', hint: 'Web research', integrated: true, defaultBaseUrl: 'https://api.tavily.com' },
];

export interface MediaModel {
  /** Stable ID used in metadata.imageModel / videoModel / audioModel. */
  id: string;
  /** Short label shown in pickers. */
  label: string;
  /** Vendor / context hint shown under the label. */
  hint: string;
  /** Provider this model is dispatched through. */
  provider: MediaProviderId;
  /**
   * Capabilities the agent may rely on when planning. Used downstream by
   * the dispatcher to decide which provider call to make.
   */
  caps?: string[];
  /** Marks the default-checked card per surface in the picker. */
  default?: boolean;
}

/**
 * Image generation models. Mirrors the breadth of
 * `packages/model-bank/src/aiModels/openai.ts` and friends in lobehub.
 */
export const IMAGE_MODELS: MediaModel[] = [DESIGN_MEDIA_SLOTS.image];
export const VIDEO_MODELS: MediaModel[] = [
  DESIGN_MEDIA_SLOTS.video,
  { id: 'hyperframes-html', label: 'HyperFrames', hint: 'Local HTML to MP4', provider: 'hyperframes', caps: ['t2v'] },
];
export const AUDIO_MODELS_BY_KIND: Record<AudioKind, MediaModel[]> = {
  speech: [DESIGN_MEDIA_SLOTS.speech], music: [DESIGN_MEDIA_SLOTS.music], sfx: [DESIGN_MEDIA_SLOTS.sfx],
};

export const MEDIA_ASPECTS: MediaAspect[] = ['1:1', '16:9', '9:16', '4:3', '3:4'];

export const VIDEO_LENGTHS_SEC: number[] = [3, 5, 8, 10, 15, 30];
export const AUDIO_DURATIONS_SEC: number[] = [5, 10, 15, 30, 60, 120];

export const DEFAULT_IMAGE_MODEL = DESIGN_MEDIA_SLOTS.image.id;
export const DEFAULT_VIDEO_MODEL = DESIGN_MEDIA_SLOTS.video.id;
export const DEFAULT_AUDIO_MODEL: Record<AudioKind, string> = {
  music: DESIGN_MEDIA_SLOTS.music.id, speech: DESIGN_MEDIA_SLOTS.speech.id, sfx: DESIGN_MEDIA_SLOTS.sfx.id,
};

/**
 * Look up a model record across all surfaces by ID. Returns null if the
 * agent passes an unknown model — the dispatcher rejects with a clear
 * error so the agent re-plans instead of silently falling back.
 */
const MEDIA_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'nano-banana': 'vela/nano-banana-2',
  'nano-banana-2': 'vela/nano-banana-2',
  'nano-banana-2-lite': 'vela/nano-banana-2-lite',
  // Preserve existing project metadata while removing the Codex renderer.
  'codex-gpt-image-2': 'vela/gpt-image-2',
};

export function canonicalMediaModelId(id: string): string {
  return MEDIA_MODEL_ALIASES[id] ?? id;
}

/**
 * A prompt template recommends a model family; it is not an explicit BYOK
 * provider choice. Legacy first-party templates used the unqualified
 * `gpt-image-2` family id, so keep those on the managed Cloud route while
 * preserving `gpt-image-2` for users who select OpenAI directly.
 */
export function imageModelIdForPromptTemplate(_id: string): string {
  return DESIGN_MEDIA_SLOTS.image.id;
}

export function findMediaModel(id: string): MediaModel | null {
  const all: MediaModel[] = [
    ...IMAGE_MODELS,
    ...VIDEO_MODELS,
    ...AUDIO_MODELS_BY_KIND.music,
    ...AUDIO_MODELS_BY_KIND.speech,
    ...AUDIO_MODELS_BY_KIND.sfx,
  ];
  const canonicalId = canonicalMediaModelId(id);
  return all.find((m) => m.id === canonicalId) ?? null;
}

export function findProvider(id: MediaProviderId): MediaProvider | null {
  return MEDIA_PROVIDERS.find((p) => p.id === id) ?? null;
}

/**
 * Resolve the provider that owns a model id. Live AIHubMix catalogue ids are
 * `aihubmix-` prefixed and absent from the static registry, so match that
 * namespace first; every other id resolves through {@link findMediaModel}.
 * Returns undefined for unknown ids.
 */
export function mediaModelProviderId(id: string): MediaProviderId | undefined {
  if (id.startsWith('aihubmix-')) return 'aihubmix';
  return findMediaModel(id)?.provider;
}

/** All model IDs grouped by surface, used for prompt-side disclosure. */
export function modelIdsBySurface(): {
  image: string[];
  video: string[];
  audio: { music: string[]; speech: string[]; sfx: string[] };
} {
  return {
    image: IMAGE_MODELS.map((m) => m.id),
    video: VIDEO_MODELS.map((m) => m.id),
    audio: {
      music: AUDIO_MODELS_BY_KIND.music.map((m) => m.id),
      speech: AUDIO_MODELS_BY_KIND.speech.map((m) => m.id),
      sfx: AUDIO_MODELS_BY_KIND.sfx.map((m) => m.id),
    },
  };
}

/**
 * Group a flat list of {@link MediaModel} by provider while preserving
 * the catalogue order. Used by the picker to render section headers.
 */
export function groupByProvider(models: MediaModel[]): Array<{
  provider: MediaProvider;
  models: MediaModel[];
}> {
  const order: MediaProviderId[] = [];
  const map = new Map<MediaProviderId, MediaModel[]>();
  for (const m of models) {
    if (!map.has(m.provider)) {
      order.push(m.provider);
      map.set(m.provider, []);
    }
    map.get(m.provider)!.push(m);
  }
  return order
    .map((id) => {
      const provider = findProvider(id);
      const list = map.get(id) ?? [];
      return provider ? { provider, models: list } : null;
    })
    .filter((entry): entry is { provider: MediaProvider; models: MediaModel[] } => entry != null);
}

export interface VelaImageModelOptions {
  aspects: readonly MediaAspect[];
  resolutions: readonly string[];
  aspectResolutions?: Readonly<Record<string, readonly string[]>>;
  qualities?: readonly string[];
  defaultAspect?: MediaAspect;
  defaultResolution?: string;
  defaultQuality?: string;
}

const VELA_IMAGE_MODEL_OPTIONS: Readonly<Record<string, VelaImageModelOptions>> = {
  'vela/gpt-image-2': {
    aspects: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    resolutions: ['1K', '2K'],
    aspectResolutions: {
      '1:1': ['1K', '2K'],
      '4:3': ['1K', '2K'],
      '3:4': ['1K', '2K'],
      '16:9': ['2K'],
      '9:16': ['2K'],
    },
    qualities: ['low', 'medium', 'high'],
    defaultAspect: '1:1',
    defaultResolution: '1K',
    defaultQuality: 'low',
  },
  'vela/nano-banana-2': {
    aspects: ['1:1', '16:9', '9:16', '4:3', '3:4'],
    resolutions: ['1K', '2K'],
    defaultAspect: '1:1',
    defaultResolution: '2K',
  },
  'vela/nano-banana-2-lite': {
    aspects: ['1:1', '16:9', '9:16', '4:3', '3:4'],
    resolutions: ['1K'],
    defaultAspect: '1:1',
    defaultResolution: '1K',
  },
  'vela/seedream-5.0': {
    aspects: ['1:1', '16:9', '9:16', '4:3', '3:4'],
    resolutions: ['2K'],
    defaultAspect: '1:1',
    defaultResolution: '2K',
  },
  'vela/seedream-5.0-pro': {
    aspects: ['1:1', '16:9', '9:16', '4:3', '3:4'],
    resolutions: ['1K', '2K'],
    aspectResolutions: {
      '1:1': ['1K', '2K'],
      '16:9': ['2K'],
      '9:16': ['2K'],
      '4:3': ['2K'],
      '3:4': ['2K'],
    },
    defaultAspect: '1:1',
    defaultResolution: '2K',
  },
  'vela/seedream-5.5': {
    aspects: ['1:1'],
    resolutions: ['1K', '2K'],
    defaultAspect: '1:1',
    defaultResolution: '2K',
  },
};

export function velaImageModelOptions(modelId: string): VelaImageModelOptions | undefined {
  return VELA_IMAGE_MODEL_OPTIONS[canonicalMediaModelId(modelId)];
}
