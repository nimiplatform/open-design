import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runVelaCommand,
  velaCommandStderr,
} from '../src/integrations/vela-command.js';
import {
  VELA_SAFETY_REJECTION_CODE,
  VelaMediaError,
  renderVelaImage,
} from '../src/media/vela.js';
import { writeNodeAgent } from './helpers/node-agent.js';

// The process boundary itself, with a real child process.
//
// The sibling suite builds its rejections by hand, which proves the decoder but
// assumes the thing that was actually broken: that a non-zero exit still
// carries the CLI's stdout back to us. `vela image gen --json` writes the whole
// task object and only *then* exits 1, and the daemon used to reject with the
// bare exec error and drop that stdout. Nothing short of spawning a real
// process that behaves that way can show the recovery works.

let binDir: string;

/** A stand-in `vela` that reproduces the real CLI's failure protocol. */
function writeFakeVela(output: { stdout?: string; stderr?: string; exitCode?: number }): Promise<string> {
  return writeNodeAgent(join(binDir, 'vela'), `#!${process.execPath}
if (process.argv.slice(2).join(' ') === 'media models --json') {
  console.log(JSON.stringify({ models: [{ kind: 'image', model: ${JSON.stringify(imageInput().model)} }] }));
} else if (process.argv[2] === 'image' && process.argv[3] === 'gen') {
  const { stdout, stderr, exitCode = 1 } = ${JSON.stringify(output)};
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = exitCode;
} else {
  throw new Error('Unexpected test command');
}
`);
}

/** The task object the real CLI prints for a refused request. */
function safetyTaskJson(subject?: string): string {
  return JSON.stringify({
    task_id: 'mit_process_test',
    status: 'failed',
    model: 'seedream-5.0-pro',
    error: {
      code: 'safety_rejection',
      message: 'the request was rejected by a content safety policy',
      ...(subject ? { subject } : {}),
      retryable: false,
    },
  });
}

function imageInput(): Parameters<typeof renderVelaImage>[0] {
  return {
    aspect: undefined,
    imageRefs: [],
    model: 'seedream-5.0-pro',
    prompt: 'a portrait of a specific living public figure',
    quality: undefined,
    resolution: undefined,
    wireModel: 'seedream-5.0-pro',
    workspaceId: 'team-1',
  };
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), 'od-vela-safety-'));
});

afterEach(() => {
  rmSync(binDir, { recursive: true, force: true });
});

describe('a real vela process that refuses and exits non-zero', () => {
	it('preserves stderr separately from the exec error message', async () => {
		const bin = await writeFakeVela({
			stderr: 'Error: perform media request GET /api/v1/media/images/tasks/mit_process_timeout: operation timed out',
		});
		const thrown = await runVelaCommand(['image', 'gen'], {
			env: { ...process.env, VELA_BIN: bin },
		}).catch((error: unknown) => error);

		expect(thrown).toMatchObject({ code: 1 });
		expect(velaCommandStderr(thrown)).toContain('mit_process_timeout');
	});

	it('preserves an arbitrary provider code and safe message across the process boundary', async () => {
		const providerTask = JSON.stringify({
			task_id: 'mit_process_test',
			status: 'failed',
			model: 'seedream-5.0-pro',
			error: {
				code: 'sensitive_words_detected',
				message: 'sensitive_words_detected',
			},
		});
		const bin = await writeFakeVela({ stdout: providerTask });

		const thrown = await renderVelaImage(imageInput(), (args, options) =>
			runVelaCommand(args, { ...options, env: { ...process.env, VELA_BIN: bin } }),
		).catch((error: unknown) => error);

		expect(thrown).toBeInstanceOf(VelaMediaError);
		expect((thrown as VelaMediaError).code).toBe('sensitive_words_detected');
		expect((thrown as VelaMediaError).message).toContain('sensitive_words_detected');
	});

  it('still yields the structured verdict, subject and all', async () => {
    // stdout carries the task; stderr carries the human line; exit is 1 --
    // exactly the real CLI's shape.
    const bin = await writeFakeVela({
      stdout: safetyTaskJson('prompt'),
      stderr: 'image task mit_process_test failed: safety_rejection',
    });

    const thrown = await renderVelaImage(imageInput(), (args, options) =>
      runVelaCommand(args, { ...options, env: { ...process.env, VELA_BIN: bin } }),
    ).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(VelaMediaError);
    const verdict = thrown as VelaMediaError;
    expect(verdict.code).toBe(VELA_SAFETY_REJECTION_CODE);
    expect(verdict.subject).toBe('prompt');
    expect(verdict.retryable).toBe(false);
  });

  it('reports no subject when the supplier proved none', async () => {
    const bin = await writeFakeVela({ stdout: safetyTaskJson() });

    const thrown = await renderVelaImage(imageInput(), (args, options) =>
      runVelaCommand(args, { ...options, env: { ...process.env, VELA_BIN: bin } }),
    ).catch((error: unknown) => error);

    expect((thrown as VelaMediaError).code).toBe(VELA_SAFETY_REJECTION_CODE);
    expect((thrown as VelaMediaError).subject).toBeUndefined();
  });

  // The negative half at the same boundary: a CLI that dies before producing
  // any task must not acquire a policy verdict from nowhere.
  it('leaves a crash with no task output as an ordinary failure', async () => {
    const bin = await writeFakeVela({
      stderr: 'vela: could not reach the control plane',
      exitCode: 3,
    });

    const thrown = await renderVelaImage(imageInput(), (args, options) =>
      runVelaCommand(args, { ...options, env: { ...process.env, VELA_BIN: bin } }),
    ).catch((error: unknown) => error);

    expect(thrown).not.toBeInstanceOf(VelaMediaError);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({ code: 3 });
    expect(velaCommandStderr(thrown)).toContain('could not reach the control plane');
  });
});
