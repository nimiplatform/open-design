import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'dist-electron');
await mkdir(out, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['apps/packaged/src/nimi-host.ts'],
  outfile: path.join(out, 'main.js'),
  bundle: true, external: ['electron', '@nimiplatform/*', '@open-design/desktop/main'], platform: 'node', format: 'esm', target: 'node24',
  define: { __NIMI_ELECTRON_PRODUCTION__: 'false' },
});
await build({
  absWorkingDir: root,
  entryPoints: ['apps/desktop/src/main/nimi-preload.cts'],
  outfile: path.join(out, 'preload.cjs'),
  bundle: true, external: ['electron'], platform: 'node', format: 'cjs', target: 'node24',
});
await copyFile(path.join(root, 'apps/web/public/app-icon.png'), path.join(out, 'app-icon.png'));
