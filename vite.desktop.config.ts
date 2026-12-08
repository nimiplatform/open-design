import { readFileSync } from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import {
  parseAppManifestV2,
  projectShellBootstrapFromManifest,
} from '@nimiplatform/app-tools/vite';

const root = import.meta.dirname;
const desktopShellBootstrap = projectShellBootstrapFromManifest(
  parseAppManifestV2(readFileSync(path.join(root, 'nimi.app.yaml'), 'utf8')),
  { carrier: 'native' },
);

export default defineConfig({
  root: path.join(root, 'apps/web/nimi'),
  publicDir: path.join(root, 'apps/web/public'),
  plugins: [react(), tailwindcss(), {
    name: 'open-design-desktop-entry',
    transformIndexHtml: { order: 'pre', handler: html => html.replace('main.web.tsx', 'main.desktop.tsx') },
  }],
  define: {
    __NIMI_APP_SHELL_BOOTSTRAP__: JSON.stringify(desktopShellBootstrap),
  },
  resolve: { dedupe: ['react', 'react-dom', 'react/jsx-runtime'] },
  build: { outDir: path.join(root, 'dist-renderer'), emptyOutDir: true },
});
