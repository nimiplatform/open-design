import { spawnSync } from "node:child_process";

export function runWorkflowPython(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  // Windows Python installs expose python.exe. Keep piped template text UTF-8.
  const command = process.platform === "win32" ? "python.exe" : "python3";
  const result = spawnSync(command, ["-B", "-X", "utf8", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env, GITHUB_OUTPUT: undefined },
  });
  if (result.error) throw result.error;
  return result;
}
