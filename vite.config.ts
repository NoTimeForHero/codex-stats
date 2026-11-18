import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { appVersion, version } from './package.json';

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __PACKAGE_VERSION__: JSON.stringify(version),
  },
  build: { outDir: 'dist/client', emptyOutDir: true },
  server: { port: 5173, strictPort: true, proxy: { '/api': { target: 'http://127.0.0.1:3210', changeOrigin: true } } },
});
