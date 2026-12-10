import { defineConfig } from 'vite';

const gateway = 'http://127.0.0.1:19280';

export default defineConfig({
  server: {
    proxy: {
      '/api': {
        target: gateway, changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (request, incoming) => {
            if (incoming.headers.origin === `http://${incoming.headers.host}`) request.setHeader('origin', gateway);
          });
        },
      },
      '/ws': {
        target: gateway, ws: true, changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReqWs', (request, incoming) => {
            if (incoming.headers.origin === `http://${incoming.headers.host}`) request.setHeader('origin', gateway);
          });
        },
      },
    },
  },
});
