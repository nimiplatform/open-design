// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewProjectPanel } from '../../src/components/NewProjectPanel';

describe('NewProjectPanel media choices', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function createFromTab(tab: string, choice?: string) {
    const onCreate = vi.fn();
    render(
      <NewProjectPanel
        skills={[]} designSystems={[]} defaultDesignSystemId={null}
        templates={[]} onDeleteTemplate={vi.fn()} promptTemplates={[]} onCreate={onCreate}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Media' }));
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    if (choice) fireEvent.click(screen.getByRole('button', { name: choice }));
    fireEvent.change(screen.getByTestId('new-project-name'), { target: { value: 'Design' } });
    fireEvent.click(screen.getByTestId('create-project'));
    expect(onCreate).toHaveBeenCalledTimes(1);
    return onCreate.mock.calls[0]![0].metadata;
  }

  it('creates an image with aspect controls and no provider setup', () => {
    expect(createFromTab('Image')).toMatchObject({
      kind: 'image', imageModel: 'image.generate', imageAspect: '1:1',
    });
    expect(screen.queryByTestId('model-picker-trigger')).toBeNull();
    expect(document.querySelector('nimi-model-pill')?.getAttribute('slot-id')).toBe('image');
  });

  it('opens the video slot for generated videos', () => {
    expect(createFromTab('Video')).toMatchObject({ kind: 'video', videoModel: 'video.generate' });
    expect(document.querySelector('nimi-model-pill')?.getAttribute('slot-id')).toBe('video');
  });

  it('keeps HyperFrames as an explicit local video option', () => {
    expect(createFromTab('Video', 'HyperFrames')).toMatchObject({
      kind: 'video', videoModel: 'hyperframes-html',
    });
    expect(document.querySelector('nimi-model-pill')).toBeNull();
  });

  it.each([
    ['Music', 'music', 'music.generate'],
    ['SFX', 'sfx', 'audio.sound_effect.generate'],
    ['Speech / TTS', 'speech', 'audio.synthesize'],
  ])('creates %s projects with the selected audio task', (choice, audioKind, audioModel) => {
    expect(createFromTab('Audio', choice)).toMatchObject({ kind: 'audio', audioKind, audioModel });
    expect(document.querySelector('nimi-model-pill')?.getAttribute('slot-id')).toBe(audioKind);
  });

  it('retains a template and its aspect without overriding the app model', async () => {
    const template = {
      id: 'legacy-gpt-image-template',
      surface: 'image' as const,
      title: 'Legacy GPT image template',
      summary: 'A legacy first-party image template.',
      category: 'Poster',
      tags: ['legacy'],
      model: 'gpt-image-2',
      aspect: '16:9' as const,
      source: {
        repo: 'example/templates',
        license: 'MIT',
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      promptTemplate: {
        ...template,
        prompt: 'A detailed cinematic image prompt with enough content for validation.',
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    const onCreate = vi.fn();

    render(
      <NewProjectPanel
        skills={[]}
        designSystems={[]}
        defaultDesignSystemId={null}
        templates={[]}
        onDeleteTemplate={vi.fn()}
        promptTemplates={[template]}
        onCreate={onCreate}
        mediaProviders={{
          openai: {
            apiKey: '',
            apiKeyConfigured: true,
            apiKeyTail: '1234',
            baseUrl: '',
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Media' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Image' }));
    fireEvent.click(screen.getByTestId('prompt-template-trigger'));
    fireEvent.click(screen.getByRole('option', { name: /Legacy GPT image template/ }));
    await waitFor(() => {
      expect(screen.getByTestId('prompt-template-body')).toHaveValue(
        'A detailed cinematic image prompt with enough content for validation.',
      );
    });
    fireEvent.change(screen.getByTestId('new-project-name'), {
      target: { value: 'Managed template image' },
    });
    fireEvent.click(screen.getByTestId('create-project'));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          kind: 'image',
          imageModel: 'image.generate',
          imageAspect: '16:9',
          promptTemplate: expect.objectContaining({
            model: 'image.generate',
          }),
        }),
      }),
    );
  });
});
