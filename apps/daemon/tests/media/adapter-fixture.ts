import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';

import * as models from '../../src/media/models.js';

type AdapterInput = {
  provider: string;
  ids: readonly string[];
} & (
  | { surface: 'audio'; audioKind: models.AudioKind }
  | { surface: 'image' | 'video'; audioKind?: never }
);

// Only the private wire adapters need synthetic inputs. Leave the product
// catalogues untouched, including the static list used by Vela's own checks.
export function mockMediaAdapterModels(inputs: readonly AdapterInput[]) {
  const spy = vi.spyOn(models, 'modelsForSurface').mockImplementation((surface, audioKind) =>
    inputs
      .filter((input) => input.surface === surface && input.audioKind === audioKind)
      .flatMap(({ provider, ids }) =>
        ids.map((id) => ({ id, provider, label: id, hint: '', caps: [] }))),
  );
  return () => spy.mockRestore();
}

// Return the cleanup to Vitest from the suite's beforeEach.
export function setupMediaAdapter(projectRoot: string, inputs: readonly AdapterInput[]) {
  const home = vi.spyOn(os, 'homedir').mockReturnValue(projectRoot);
  vi.stubEnv('HOME', projectRoot);
  vi.stubEnv('USERPROFILE', projectRoot);
  vi.stubEnv('OD_DATA_DIR', path.join(projectRoot, '.od'));
  vi.stubEnv('OD_MEDIA_CONFIG_DIR', undefined);
  vi.stubEnv('OD_MEDIA_MODEL_ALIASES', undefined);
  vi.stubEnv('OD_MEDIA_ALLOW_STUBS', undefined);
  const unexpectedFetch = vi.fn().mockRejectedValue(new Error('Unexpected media adapter request'));
  vi.stubGlobal('fetch', unexpectedFetch);
  const restoreModels = mockMediaAdapterModels(inputs);
  return () => {
    restoreModels();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    home.mockRestore();
    expect(unexpectedFetch).not.toHaveBeenCalled();
  };
}
