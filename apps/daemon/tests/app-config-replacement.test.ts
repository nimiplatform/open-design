import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readAppConfig, readMetricsConsent, writeAppConfig } from '../src/app-config.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});

let root: string;
let file: string;
const original = JSON.stringify({ onboardingCompleted: true });
const locked = Object.assign(new Error('busy destination'), { code: 'EPERM' });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'od-config-replace-'));
  file = join(root, 'app-config.json');
  await writeFile(file, original);
});

afterEach(async () => {
  vi.mocked(readFile).mockReset();
  vi.mocked(rename).mockReset();
  await rm(root, { recursive: true, force: true });
});

it('orders consent and preference reads around a pending Windows replacement', async () => {
  let announce!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    announce();
    await gate;
    await fs.rename(from, to);
  });
  const update = writeAppConfig(root, { skillId: 'local-selection', telemetry: { metrics: false } });
  await entered;
  vi.mocked(readFile).mockClear();
  const preferences = readAppConfig(root);
  const consent = readMetricsConsent(root);
  try {
    if (process.platform === 'win32') {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(readFile).not.toHaveBeenCalledWith(file, 'utf8');
    } else {
      // POSIX readers can open the previous complete file during the write.
      expect((await preferences).skillId).toBeUndefined();
      expect((await consent).metrics).toBe(true);
    }
  } finally {
    release();
    await update;
  }
  if (process.platform === 'win32') {
    expect(await preferences).toMatchObject({ onboardingCompleted: true, skillId: 'local-selection' });
    expect(await consent).toMatchObject({ status: 'available', metrics: false });
  }
  // Opt-out also clears the attribution record in the installation file.
  expect((await readdir(root)).sort()).toEqual(['app-config.json', 'installation.json']);
});

it('keeps the live config and reports a persistent replacement failure', async () => {
  vi.mocked(rename).mockRejectedValue(locked);
  await expect(writeAppConfig(root, { skillId: 'rejected' })).rejects.toBe(locked);
  expect(rename).toHaveBeenCalledTimes(1);
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await readdir(root)).toEqual(['app-config.json']);
});
