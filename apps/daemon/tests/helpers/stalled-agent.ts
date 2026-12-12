import { readdir, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// Only the run command is meant to stall. Probes must finish before it starts.
export const openCodeProbe = `
if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }
if (process.argv[2] !== 'run' || process.argv.includes('--help')) process.exit(0);
`;

// Windows can terminate a .cmd launcher without terminating its Node child.
// The runner owns its own exit, even if the test worker cannot run finally.
export const holdTestAgent = `
{
  const fs = require('node:fs');
  const launcher = process.ppid;
  const marker = __filename + '.waiting-' + process.pid;
  fs.writeFileSync(marker, '');
  setInterval(() => {
    if (!fs.existsSync(marker)) process.exit(1);
    try {
      process.kill(launcher, 0);
      process.kill(${process.pid}, 0);
    } catch {
      process.exit(1);
    }
  }, 100);
}
`;

export async function removeFakeAgent(dir: string) {
  const files = await readdir(dir);
  const waiting = files.flatMap(name => {
    const match = /\.waiting-(\d+)$/u.exec(name);
    return match ? [Number(match[1])] : [];
  });
  await rm(dir, { recursive: true, force: true });
  for (const pid of waiting) await waitForTestAgentExit(pid);
}

export async function waitForTestAgentExit(pid: number) {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error('Test agent did not exit: ' + pid);
    await delay(25);
  }
}
