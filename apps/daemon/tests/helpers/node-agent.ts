import { writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isolatedAgentPath(dir: string): string {
  // Keep the platform's process inspector available for teardown and retries.
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot!, 'System32');
    return [dir, system, join(system, 'WindowsPowerShell', 'v1.0')].join(delimiter);
  }
  return [dir, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);
}

// Windows agent discovery accepts PATHEXT entries. Pin the child to this
// Node installation even when a test replaces PATH with an empty agent home.
export async function writeNodeAgent(bin: string, source: string): Promise<string> {
  await writeFile(bin, source, { mode: 0o755 });
  if (process.platform === 'win32') {
    await writeFile(`${bin}.cmd`, `@echo off\r\n"${process.execPath}" "%~dpn0" %*\r\n`);
    return `${bin}.cmd`;
  }
  return bin;
}

export async function writeVelaCliShim(dir: string): Promise<string> {
  const fixture = new URL('../fixtures/fake-vela.mjs', import.meta.url);
  if (process.platform !== 'win32') return fileURLToPath(fixture);

  return writeNodeAgent(join(dir, 'vela'), `#!${process.execPath}
import(${JSON.stringify(fixture.href)});
`);
}

export async function writeAcpCliShim(
  dir: string,
  name: string,
  opts: {
    logPath?: string;
    cliVersion: string;
    retryable?: boolean;
    errorMessage?: string;
    promptErrorMessage?: string;
    promptErrorRetryable?: boolean;
    promptStall?: boolean;
  },
): Promise<string> {
  const fixture = new URL('../fixtures/fake-acp-handshake-cli.mjs', import.meta.url).href;
  const env = {
    FAKE_ACP_INVOCATION_LOG: opts.logPath,
    FAKE_ACP_CLI_VERSION: opts.cliVersion,
    FAKE_ACP_SESSION_NEW_ERROR_MESSAGE: opts.errorMessage,
    FAKE_ACP_SESSION_NEW_ERROR_RETRYABLE: opts.retryable ? '1' : undefined,
    FAKE_ACP_PROMPT_ERROR_MESSAGE: opts.promptErrorMessage,
    FAKE_ACP_PROMPT_ERROR_RETRYABLE: opts.promptErrorRetryable ? '1' : undefined,
    FAKE_ACP_PROMPT_STALL: opts.promptStall ? '1' : undefined,
  };
  return writeNodeAgent(join(dir, name), `#!${process.execPath}
Object.assign(process.env, ${JSON.stringify(env)});
import(${JSON.stringify(fixture)});
`);
}
