import { chmod, writeFile } from 'node:fs/promises';

// POSIX executes the fixture's shebang. Windows agent discovery needs a
// PATHEXT launcher to run that same script under the current Node runtime.
export async function makeNodeFixtureExecutable(path: string): Promise<string> {
  if (process.platform === 'win32') {
    await writeFile(`${path}.cmd`, `@echo off\r\n"${process.execPath}" "%~dpn0" %*\r\n`);
    return `${path}.cmd`;
  }
  await chmod(path, 0o755);
  return path;
}
