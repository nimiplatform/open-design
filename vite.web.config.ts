import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv, mergeConfig } from 'vite';
import { nimiWebViteConfig } from '@nimiplatform/app-tools/web';

const root = import.meta.dirname;

export default defineConfig(({ command, mode }) => mergeConfig({
  root: path.join(root, 'apps/web/nimi'),
  publicDir: path.join(root, 'apps/web/public'),
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ['react', 'react-dom', 'react/jsx-runtime'] },
  build: { outDir: path.join(root, 'dist-web'), emptyOutDir: true },
}, nimiWebViteConfig({
  root, credentialMode: 'same-origin-cookie',
  env: { ...loadEnv(mode, root, ''), ...process.env },
  serve: command === 'serve', release: mode === 'web-release',
})));
