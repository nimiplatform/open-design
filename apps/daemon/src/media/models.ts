import { DESIGN_MEDIA_SLOTS } from '@open-design/contracts';
// Daemon-side mirror of src/media/models.ts. The two files are kept in sync by hand — any model added to
// src/media/models.ts must be added here too. Drift is enforced by
// `node scripts/verify-media-models.mjs` (also exposed as
// `npm run verify:media-models`); CI should call it before publish so
// the moment one side adds a model and the other doesn't, the build
// fails with a precise diff.

export type MediaSurface = 'image' | 'video' | 'audio';
export type AudioKind = 'music' | 'speech' | 'sfx';

export type MediaProvider = {
  id: string;
  label: string;
  hint: string;
  integrated: boolean;
  defaultBaseUrl?: string;
  docsUrl?: string;
  credentialsRequired?: boolean;
  settingsVisible?: boolean;
  supportsCustomModel?: boolean;
  customModelPlaceholder?: string;
};

export type MediaModel = {
  id: string;
  label: string;
  hint: string;
  provider: string;
  caps: string[];
  default?: boolean;
};

export const MEDIA_PROVIDERS: MediaProvider[] = [
  { id: 'nimi', label: 'Nimi', hint: 'Nimi AI', integrated: true, credentialsRequired: false, settingsVisible: false },
  { id: 'hyperframes', label: 'HyperFrames', hint: 'Local HTML to MP4', integrated: true, credentialsRequired: false, settingsVisible: false },
  { id: 'tavily', label: 'Tavily Search', hint: 'Web research', integrated: true, defaultBaseUrl: 'https://api.tavily.com' },
];

export const IMAGE_MODELS: MediaModel[] = [DESIGN_MEDIA_SLOTS.image];
export const VIDEO_MODELS: MediaModel[] = [
  DESIGN_MEDIA_SLOTS.video,
  { id: 'hyperframes-html', label: 'HyperFrames', hint: 'Local HTML to MP4', provider: 'hyperframes', caps: ['t2v'] },
];
export const AUDIO_MODELS_BY_KIND: Record<AudioKind, MediaModel[]> = {
  speech: [DESIGN_MEDIA_SLOTS.speech], music: [DESIGN_MEDIA_SLOTS.music], sfx: [DESIGN_MEDIA_SLOTS.sfx],
};

export const MEDIA_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4'];
export const VIDEO_LENGTHS_SEC = [3, 5, 8, 10, 15, 30];
export const AUDIO_DURATIONS_SEC = [5, 10, 15, 30, 60, 120];

const MEDIA_MODEL_ALIASES: Readonly<Record<string, string>> = {
  // Product-facing shorthand. Keep the local Google model on its explicit
  // registry id (`gemini-3.1-flash-image-preview`) so this unqualified name
  // cannot silently leave the managed Cloud route.
  'nano-banana': 'vela/nano-banana-2',
  'nano-banana-2': 'vela/nano-banana-2',
  'nano-banana-2-lite': 'vela/nano-banana-2-lite',
  // Preserve existing project metadata while removing the Codex renderer.
  'codex-gpt-image-2': 'vela/gpt-image-2',
};

export function canonicalMediaModelId(id: string): string {
  return MEDIA_MODEL_ALIASES[id] ?? id;
}

export function findMediaModel(id: string): MediaModel | null {
  const all = [
    ...IMAGE_MODELS,
    ...VIDEO_MODELS,
    ...AUDIO_MODELS_BY_KIND.music,
    ...AUDIO_MODELS_BY_KIND.speech,
    ...AUDIO_MODELS_BY_KIND.sfx,
  ];
  const canonicalId = canonicalMediaModelId(id);
  return all.find((m) => m.id === canonicalId) || null;
}

export function findProvider(id: string): MediaProvider | null {
  return MEDIA_PROVIDERS.find((p) => p.id === id) || null;
}

export function modelsForSurface(surface: MediaSurface, audioKind?: AudioKind): MediaModel[] {
  if (surface === 'image') return IMAGE_MODELS;
  if (surface === 'video') return VIDEO_MODELS;
  if (surface === 'audio') {
    const k = audioKind || 'music';
    return AUDIO_MODELS_BY_KIND[k] || AUDIO_MODELS_BY_KIND.music;
  }
  return [];
}
