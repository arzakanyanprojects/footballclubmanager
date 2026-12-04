import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src',
  base: './',
  plugins: [react()],
  // 127.0.0.1, not "localhost": on some PCs localhost resolves to IPv6 (::1) only, and `wait-on tcp:…` in
  // `npm run dev` then never sees the server, so Electron never starts.
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: { outDir: '../dist', emptyOutDir: true },
});
