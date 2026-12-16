import { describe, expect, it } from 'vitest';

import {
  IMAGE_MODELS,
  MEDIA_PROVIDERS,
  canonicalMediaModelId,
  findMediaModel,
  modelsForSurface,
} from '../../src/media/models.js';

describe('media model catalog', () => {
  it('offers only Nimi for image generation and editing', () => {
    expect(IMAGE_MODELS).toEqual([
      expect.objectContaining({ id: 'image.generate', provider: 'nimi', caps: ['t2i', 'i2i'], default: true }),
    ]);
    expect(findMediaModel('image.generate')).toEqual(IMAGE_MODELS[0]);
  });

  it('keeps the Codex metadata migration without enabling the old cloud route', () => {
    expect(canonicalMediaModelId('codex-gpt-image-2')).toBe('vela/gpt-image-2');
    expect(findMediaModel('codex-gpt-image-2')).toBeNull();
    expect(findMediaModel('vela/gpt-image-2')).toBeNull();
  });

  it('does not register an explicit OpenAI BYOK selection', () => {
    expect(canonicalMediaModelId('gpt-image-2')).toBe('gpt-image-2');
    expect(findMediaModel('gpt-image-2')).toBeNull();
  });

  it('keeps local HyperFrames in video and each Nimi audio model in its own slot', () => {
    expect(modelsForSurface('video')).toEqual([
      expect.objectContaining({ id: 'video.generate', provider: 'nimi', caps: ['t2v', 'i2v'], default: true }),
      expect.objectContaining({ id: 'hyperframes-html', provider: 'hyperframes', caps: ['t2v'] }),
    ]);
    expect(modelsForSurface('audio', 'speech')).toEqual([
      expect.objectContaining({ id: 'audio.synthesize', provider: 'nimi', caps: ['tts'], default: true }),
    ]);
    expect(modelsForSurface('audio', 'music')).toEqual([
      expect.objectContaining({ id: 'music.generate', provider: 'nimi', caps: ['music'], default: true }),
    ]);
    expect(modelsForSurface('audio', 'sfx')).toEqual([
      expect.objectContaining({ id: 'audio.sound_effect.generate', provider: 'nimi', caps: ['sfx'], default: true }),
    ]);
  });

  it('exposes only Tavily for user credentials', () => {
    expect(MEDIA_PROVIDERS.map(({ id }) => id).sort()).toEqual(['hyperframes', 'nimi', 'tavily']);
    expect(MEDIA_PROVIDERS.filter((p) => p.credentialsRequired !== false).map((p) => p.id)).toEqual(['tavily']);
    expect(MEDIA_PROVIDERS.filter((p) => p.settingsVisible !== false).map((p) => p.id)).toEqual(['tavily']);
  });
});
