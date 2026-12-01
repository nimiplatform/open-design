import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  root: path.join(import.meta.dirname, 'apps/web/nimi'),
  publicDir: path.join(import.meta.dirname, 'apps/web/public'),
  plugins: [react(), tailwindcss(), {
    name: 'open-design-desktop-entry',
    transformIndexHtml: { order: 'pre', handler: html => html.replace('main.web.tsx', 'main.desktop.tsx') },
  }],
  resolve: { dedupe: ['react', 'react-dom', 'react/jsx-runtime'] },
  build: { outDir: path.join(import.meta.dirname, 'dist-renderer'), emptyOutDir: true },
});
