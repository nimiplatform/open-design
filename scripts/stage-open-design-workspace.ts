import { spawnSync } from 'node:child_process';
import { access, copyFile, mkdir, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { copyBundledResourceTrees } from '../tools/pack/src/resources/index.ts';

// The renderer and native Host live in the ASAR. The Node executable, project
// resources and daemon's native dependencies must be real files on disk.
export async function stageOpenDesignWorkspace(staging: string, root: string) {
  const workspace = path.join(staging, 'workspace');
  const daemon = path.join(workspace, 'apps', 'daemon');
  await mkdir(path.dirname(daemon), { recursive: true });
  const manager = process.env.npm_execpath;
  if (!manager) throw new Error('Run the native production build using the project pnpm.');
  // pnpm 10's legacy hoisted deploy ignores the workspace lock. Use the shared
  // lock for this deployment only, and refuse pnpm's fallback if it is absent.
  await access(path.join(root, 'pnpm-lock.yaml'));
  const deployArgs = [
    '--filter', '@open-design/daemon', '--config.node-linker=hoisted',
    '--config.inject-workspace-packages=true', 'deploy', '--prod', daemon,
  ];
  const isJsEntry = /\.[cm]?js$/iu.test(manager);
  const deploy = spawnSync(isJsEntry ? process.execPath : manager, isJsEntry ? [manager, ...deployArgs] : deployArgs, {
    cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, OPEN_DESIGN_POSTINSTALL_PHASE: 'dependencies' },
  });
  if (deploy.error) throw deploy.error;
  if (deploy.status !== 0) throw new Error('Could not deploy the OpenDesign daemon.');
  // Only shared-lock deployment writes this lock. Its install manifest and
  // pnpm metadata contain absolute build paths and are not runtime inputs.
  await unlink(path.join(daemon, 'pnpm-lock.yaml'));
  await copyFile(path.join(root, 'apps', 'daemon', 'package.json'), path.join(daemon, 'package.json'));
  await unlink(path.join(daemon, 'node_modules', '.pnpm', 'lock.yaml'));
  await unlink(path.join(daemon, 'node_modules', '.modules.yaml'));
  await unlink(path.join(daemon, 'node_modules', '.pnpm-workspace-state-v1.json'));
  await readFile(path.join(daemon, 'dist', 'nimi-worker.js'));
  const require = createRequire(path.join(root, 'package.json'));
  const windows = process.platform === 'win32';
  const nodeRoot = path.dirname(require.resolve((windows ? 'node-win-x64' : 'node-bin-darwin-arm64') + '/package.json'));
  const executable = windows ? 'node.exe' : 'node';
  await mkdir(path.join(workspace, 'bin'), { recursive: true });
  await copyFile(path.join(nodeRoot, 'bin', executable), path.join(workspace, 'bin', executable));
  await copyFile(path.join(root, 'licenses', 'node-24.24.0.txt'), path.join(workspace, 'bin', 'NODE-LICENSE'));
  await copyFile(path.join(root, 'LICENSE'), path.join(workspace, 'LICENSE'));
  await copyBundledResourceTrees({ workspaceRoot: root, resourceRoot: path.join(workspace, 'content') });
  // On POSIX, pnpm deploy links package CLIs into node_modules/**/.bin; the
  // packaged daemon imports packages directly and never runs .bin shims.
  const binDirs: string[] = [];
  for (const entry of await readdir(path.join(daemon, 'node_modules'), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === '.bin') {
      binDirs.push(path.join(entry.parentPath, entry.name));
    }
  }
  await Promise.all(binDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  // Junctions in an extracted Windows package can still refer to the author's
  // pnpm store or a staging path. Refuse to distribute such a payload.
  for (const entry of await readdir(daemon, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error('Daemon deployment contains a link: ' + path.relative(daemon, path.join(entry.parentPath, entry.name)));
    }
  }
  return workspace;
}
