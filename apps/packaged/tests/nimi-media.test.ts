import { expect, it, vi } from 'vitest';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import { generateDesignMedia } from '../src/nimi-media.js';

it.each([
  ['image', undefined, 'image', 'image-generate'],
  ['audio', 'speech', 'speech', 'speech-synthesize'],
  ['audio', 'sfx', 'sfx', 'sound-effect-generate'],
  ['audio', 'music', 'music', 'music-generate'],
] as const)('submits %s %s on its own slot', async (surface, audioKind, slotId, type) => {
  const submit = vi.fn().mockRejectedValue(new Error('job unavailable'));
  const services = { ai: { scenarioJobs: { submit } } } as unknown as NimiElectronAppBusinessServices;
  await expect(generateDesignMedia(services, {
    surface, ...(audioKind ? { audioKind } : {}), prompt: 'Morning', refs: [],
  }, new AbortController().signal, 'media-request')).rejects.toThrow('job unavailable');
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type }), {
    clientSubmissionId: 'media-request', selection: { slotId },
  });
});

it('retrieves a native video job that completes on a later Get without resubmitting generation', async () => {
  const id = 'job-video-1';
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const artifact = { artifactId: 'video-1', mimeType: 'video/mp4', bytes: new Uint8Array(), sizeBytes: bytes.length,
    sha256: '1'.repeat(64), durationMs: 1000, width: 64, height: 64, sampleRateHz: 0, channels: 0 };
  const running = { jobId: id, scenarioType: 'video-generate', status: 'running', progressPercent: 0, progressCurrentStep: 0,
    progressTotalSteps: 1, reasonCode: '', reasonDetail: '', artifacts: [], traceId: 'video-trace',
    createdAt: null, updatedAt: null, transcriptionText: '' };
  const completed = { ...running, status: 'completed', progressPercent: 100, progressCurrentStep: 1, artifacts: [artifact] };
  const submit = vi.fn(async () => ({ job: running }));
  let reads = 0;
  const get = vi.fn(async () => ({ job: ++reads === 1 ? running : completed, asset: null, voiceReference: null }));
  const services = { ai: { scenarioJobs: {
    submit, get, subscribe: async () => ({ cancel: async () => {}, async *[Symbol.asyncIterator]() {} }),
  }, artifacts: { read: async () => ({ bytes, mimeType: artifact.mimeType, sizeBytes: bytes.length }) } } };
  const result = await generateDesignMedia(services as unknown as NimiElectronAppBusinessServices,
    { surface: 'video', prompt: 'A green leaf', refs: [], duration: 5 }, new AbortController().signal, 'open-design-video-1');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ type: 'video-generate' }), {
    clientSubmissionId: 'open-design-video-1', selection: { slotId: 'video' },
  });
  expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(result).toEqual({ base64: Buffer.from(bytes).toString('base64'), mime: 'video/mp4' });
}, 15_000);

it('omits optional image fields on default call and negotiates aspect, size, quality, style, format, and negativePrompt by capability profile', async () => {
  const submitWith = async (
    input: Partial<Parameters<typeof generateDesignMedia>[1]>,
    snapshot?: unknown,
  ) => {
    const submit = vi.fn().mockRejectedValue(new Error('stop'));
    const get = vi.fn(async () => snapshot);
    const services = {
      ...(snapshot !== undefined ? { aiConfig: { get } } : {}),
      ai: { scenarioJobs: { submit } },
    } as unknown as NimiElectronAppBusinessServices;
    await expect(generateDesignMedia(
      services,
      { surface: 'image', prompt: 'Morning light', refs: [], ...input },
      new AbortController().signal,
      'img-req',
    )).rejects.toThrow('stop');
    expect(submit).toHaveBeenCalledTimes(1);
    return { spec: submit.mock.calls[0]?.[0], get };
  };

  // Default call omits aspectRatio, size, quality, style, negativePrompt, outputFormat
  const defaultRun = await submitWith({});
  expect(defaultRun.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: '',
    n: 1,
    size: '',
    aspectRatio: '',
    quality: '',
    style: '',
  });

  // Local SD profile: empty supportedAspectRatios & supportedSizes, png only, negativePrompt supported
  const localSdSnapshot = {
    revision: '1',
    effectiveSelections: [{
      capabilityContract: 'image.generate',
      state: 'ready',
      resource: {
        oneofKind: 'local',
        local: {
          loadoutRef: 'qwen-image-local',
          capabilityProfile: {
            wireDialect: '',
            inputRoles: [],
            silentIgnoreFields: [],
            detail: {
              oneofKind: 'image',
              image: {
                supportedBackgrounds: [],
                supportedControlTypes: [],
                supportedOutputFormats: ['png'],
                supportedSizes: [],
                supportedAspectRatios: [],
                supportsNegativePrompt: true,
                supportsSeed: true,
                supportsStrength: false,
                supportedScales: [],
              },
            },
          },
        },
      },
    }],
  };

  const localAspect = await submitWith({
    aspect: '16:9',
    quality: 'high',
    style: 'vivid',
    outputFormat: 'webp',
    negativePrompt: 'blurry, watermark',
  }, localSdSnapshot);
  expect(localAspect.get).toHaveBeenCalledWith({ slotId: 'image' });
  expect(localAspect.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: 'blurry, watermark',
    n: 1,
    size: '1344x768',
    aspectRatio: '',
    quality: '',
    style: '',
  });

  // Local SD accepts explicit WxH size even when supportedSizes is empty, and keeps supported png format
  const localSize = await submitWith({
    resolution: '768x768',
    outputFormat: 'png',
  }, localSdSnapshot);
  expect(localSize.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: '',
    n: 1,
    size: '768x768',
    aspectRatio: '',
    quality: '',
    style: '',
    outputFormat: 'png',
  });

  // Local SD drops non-WxH resolution tokens (e.g. --resolution 2K) and converts --aspect to 64-aligned WxH
  const localCliCombo = await submitWith({
    aspect: '9:16',
    resolution: '2K',
    quality: 'high',
  }, localSdSnapshot);
  expect(localCliCombo.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: '',
    n: 1,
    size: '768x1344',
    aspectRatio: '',
    quality: '',
    style: '',
  });

  // Cloud Connector profile: supportsNegativePrompt: false, supportedAspectRatios & 1K..8K sizes
  const cloudSnapshot = {
    revision: '2',
    effectiveSelections: [{
      capabilityContract: 'image.generate',
      state: 'ready',
      resource: {
        oneofKind: 'cloud',
        cloud: {
          connector: { connectorRef: 'conn-1', label: 'Cloud', provider: 'gemini', state: 'ready', reasons: [] },
          target: {
            connectorRef: 'conn-1',
            label: 'Gemini Image',
            capabilityContract: 'image.generate',
            target: { provider: 'gemini', modelId: 'gemini-nano-banana-3', wireDialect: 'gemini.images', targetSource: 'catalog' },
            supportedFeatures: [],
            state: 'ready',
            reasons: [],
            capabilityProfile: {
              wireDialect: 'gemini.images',
              inputRoles: [],
              silentIgnoreFields: [],
              detail: {
                oneofKind: 'image',
                image: {
                  supportedBackgrounds: [],
                  supportedControlTypes: [],
                  supportedOutputFormats: ['png', 'jpeg'],
                  supportedSizes: ['1K', '2K', '4K', '8K'],
                  supportedAspectRatios: ['1:1', '16:9', '9:16'],
                  supportsNegativePrompt: false,
                  supportsSeed: false,
                  supportsStrength: false,
                  supportedScales: [],
                },
              },
            },
          },
        },
      },
    }],
  };

  const cloudRun = await submitWith({
    aspect: '16:9',
    resolution: '2K',
    quality: 'high',
    style: 'natural',
    outputFormat: 'jpeg',
    negativePrompt: 'low quality',
  }, cloudSnapshot);
  expect(cloudRun.get).toHaveBeenCalledWith({ slotId: 'image' });
  expect(cloudRun.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: '',
    n: 1,
    size: '2K',
    aspectRatio: '16:9',
    quality: 'high',
    style: 'natural',
    outputFormat: 'jpeg',
  });

  // Cloud pixel-size model converts aspect to closest enumerated WxH when supportedAspectRatios is empty
  const cloudPixelSnapshot = {
    revision: '3',
    effectiveSelections: [{
      capabilityContract: 'image.generate',
      state: 'ready',
      capabilityProfile: {
        wireDialect: 'openai.images',
        inputRoles: [],
        silentIgnoreFields: [],
        detail: {
          oneofKind: 'image',
          image: {
            supportedBackgrounds: [],
            supportedControlTypes: [],
            supportedOutputFormats: ['png', 'webp'],
            supportedSizes: ['1024x1024', '1536x1024', '1024x1536'],
            supportedAspectRatios: [],
            supportsNegativePrompt: false,
            supportsSeed: false,
            supportsStrength: false,
            supportedScales: [],
          },
        },
      },
      resource: {
        oneofKind: 'cloud',
        cloud: {
          connector: { connectorRef: 'conn-2', label: 'Cloud', provider: 'openai', state: 'ready', reasons: [] },
          target: {
            connectorRef: 'conn-2',
            label: 'Pixel Image',
            capabilityContract: 'image.generate',
            target: { provider: 'openai', modelId: 'gpt-image-1', wireDialect: 'openai.images', targetSource: 'catalog' },
            supportedFeatures: [],
            state: 'ready',
            reasons: [],
          },
        },
      },
    }],
  };

  const cloudPixelRun = await submitWith({
    aspect: '9:16',
    outputFormat: 'webp',
    negativePrompt: 'text',
  }, cloudPixelSnapshot);
  expect(cloudPixelRun.spec).toEqual({
    type: 'image-generate',
    prompt: 'Morning light',
    negativePrompt: '',
    n: 1,
    size: '1024x1536',
    aspectRatio: '',
    quality: '',
    style: '',
    outputFormat: 'webp',
  });
});
