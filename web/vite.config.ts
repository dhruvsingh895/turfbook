import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The browser always calls the API on the same origin (`/api/v1/...`); the dev
// server proxies to Express. The browser's Origin header stays the Vite origin
// (default http://localhost:5173), which is what APP_ORIGIN in the API expects.
// Browser E2E overrides the port and proxy target so it can run on port 5273
// against an isolated API on port 3100 without touching the dev stack.
const parsedPort = Number.parseInt(process.env.VITE_DEV_PORT ?? '', 10);
const devPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 5173;
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: devPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: false,
      },
    },
  },
});
