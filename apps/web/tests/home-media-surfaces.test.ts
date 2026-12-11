import { describe, expect, it } from 'vitest';

import {
  buildHomeMediaComposer,
  metadataForHomeMediaComposer,
} from '../src/components/home-hero/media-surfaces';

describe('Home image composer metadata', () => {
  it('stores the image capability with a new project', () => {
    const composer = buildHomeMediaComposer('image', []);

    expect(metadataForHomeMediaComposer('image', composer.inputs, [])).toEqual({
      kind: 'image',
      imageModel: 'image.generate',
    });
  });

  it('keeps template provider IDs out of the active image route', () => {
    const composer = buildHomeMediaComposer('image', [], { model: 'template-model' });

    expect(metadataForHomeMediaComposer('image', composer.inputs, [])).toEqual({
      kind: 'image',
      imageModel: 'image.generate',
    });
  });

  it('retains the resolution controls', () => {
    const composer = buildHomeMediaComposer('image', []);
    const resField = composer.fields.find((field) => field.name === 'resolution');
    expect(resField?.type).toBe('select');
    expect(resField?.options).toEqual(['1k', '2k']);
    expect(composer.inputs.resolution).toBe('2k');
  });
});

describe('Home audio composer', () => {
  it('preserves a music brief without injecting a speech voice', () => {
    const { inputs } = buildHomeMediaComposer('audio', [], {
      audioType: 'music', prompt: 'A slow piano duet', voice: 'unused',
    });
    expect(inputs).toMatchObject({ model: 'music.generate', prompt: 'A slow piano duet' });
    expect(inputs).not.toHaveProperty('voice');
  });

  it('does not substitute the first voice for a missing choice', () => {
    const voices = [{ voiceId: 'available', name: 'Available' }];
    const { inputs } = buildHomeMediaComposer('audio', [], { voice: 'old-choice' }, voices);
    expect(inputs.voice).toEqual('');
    expect(buildHomeMediaComposer('audio', [], { voice: 'available' }, voices).inputs.voice).toBe('available');
  });
});
