import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API_TARGET = process.env.API_TARGET ?? 'http://localhost:8099';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In dev the browser talks to Vite and Vite forwards /api to the backend,
    // so the frontend never needs to know the backend's origin.
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      // The adsb panel's iframe and polls are site-relative too; same forwarding.
      '/adsb': { target: API_TARGET, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    // Vite 6's default floor, pinned: newer defaults assume a 2023+ browser, and /tv runs in the Fire OS 7 WebView.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
  },
});
