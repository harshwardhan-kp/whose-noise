import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { mockApiPlugin } from './mock/MOCK_server';

const useMock = process.env.MOCK === '1';

export default defineConfig({
  plugins: [react(), ...(useMock ? [mockApiPlugin()] : [])],
  server: {
    port: 5173,
    proxy: useMock
      ? undefined
      : {
          '/api': {
            target: 'http://localhost:8000',
            changeOrigin: true,
          },
          '/ws': {
            target: 'http://localhost:8000',
            ws: true,
            changeOrigin: true,
          },
        },
  },
});
