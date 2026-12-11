import { describe, expect, it } from 'vitest';

import { supportedModels } from '../../src/components/NewProjectPanel';
import { AUDIO_MODELS_BY_KIND, IMAGE_MODELS, VIDEO_MODELS } from '../../src/media/models';

describe('New project media routes', () => {
  it('does not let incoming catalog entries replace project capabilities', () => {
    const foreign = { ...IMAGE_MODELS[0]!, provider: 'stub' as const, id: 'external' };
    expect(supportedModels('image', [foreign, ...IMAGE_MODELS]).map(m => m.id)).toEqual(['image.generate']);
    expect(supportedModels('video', VIDEO_MODELS).map(m => m.id)).toEqual(['video.generate', 'hyperframes-html']);
  });

  it('keeps voice, effects and music distinct', () => {
    const kinds = Object.values(AUDIO_MODELS_BY_KIND);
    expect(kinds.flatMap(models => supportedModels('audio', models).map(m => m.id)).sort()).toEqual([
      'audio.sound_effect.generate', 'audio.synthesize', 'music.generate',
    ]);
  });
});
