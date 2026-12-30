import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite root is src/renderer (index.html lives at src/renderer/index.html).
// Build output goes to <repo>/dist, which electron/main.js loads in production.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: {
    outDir: '../../dist',
    emptyOutDir: true
  },
  server: {
    port: 5173,
    strictPort: true
  }
});
