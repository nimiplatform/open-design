import { expect, it, vi } from 'vitest';
import type { NimiElectronAppBusinessServices } from '@nimiplatform/kit/shell/electron/main';
import { generateDesignMedia } from '../src/nimi-media.js';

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
  expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(result).toEqual({ base64: Buffer.from(bytes).toString('base64'), mime: 'video/mp4' });
}, 15_000);
