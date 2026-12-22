import { readFileSync } from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const root = import.meta.dirname;
const webOutDir = path.join(root, 'dist-web');
const publicDir = path.join(root, 'apps/web/public');

export default defineConfig(({ mode }) => ({
  root: path.join(root, 'apps/web/nimi'),
  publicDir,
  plugins: [
    nimiAppVitePlugin({
      root,
      credentialMode: 'same-origin-cookie',
      env: { ...loadEnv(mode, root, ''), ...process.env },
      release: mode === 'web-release',
    }),
    // The hosted companion only uses the icon from the standalone site's public assets.
    mode === 'web-release' && {
      name: 'open-design-companion-icon',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'app-icon.png',
          source: readFileSync(path.join(publicDir, 'app-icon.png')),
        });
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: { dedupe: ['react', 'react-dom', 'react/jsx-runtime'] },
  build: { outDir: webOutDir, emptyOutDir: true, copyPublicDir: mode !== 'web-release' },
}));
