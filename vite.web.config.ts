import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const root = import.meta.dirname;
const webOutDir = path.join(root, 'dist-web');

export default defineConfig(({ mode }) => ({
  root: path.join(root, 'apps/web/nimi'),
  publicDir: path.join(root, 'apps/web/public'),
  plugins: [
    nimiAppVitePlugin({
      root,
      credentialMode: 'same-origin-cookie',
      env: { ...loadEnv(mode, root, ''), ...process.env },
      release: mode === 'web-release',
    }),
    react(),
    tailwindcss(),
  ],
  resolve: { dedupe: ['react', 'react-dom', 'react/jsx-runtime'] },
  build: { outDir: webOutDir, emptyOutDir: true },
}));
