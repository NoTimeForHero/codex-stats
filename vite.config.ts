import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist/client', emptyOutDir: false },
  server: { port: 5173, strictPort: true, proxy: { '/api': { target: 'http://127.0.0.1:3210', changeOrigin: true } } },
});
