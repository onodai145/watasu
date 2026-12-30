import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  base: '/spa/',
  build: {
    outDir: '../public/spa',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        'room-qr': fileURLToPath(new URL('./src/room-qr.ts', import.meta.url)),
      },
      preserveEntrySignatures: 'exports-only',
      output: {
        // public/app.js imports the QR module by URL.
        entryFileNames: (chunk) => chunk.name === 'room-qr' ? 'room-qr.js' : 'assets/[name]-[hash].js',
      },
    },
  },
  server: {
    proxy: {
      '/api':       'http://localhost:3000',
      '/auth':      'http://localhost:3000',
      '/admin/api': 'http://localhost:3000',
      '/setup': {
        target: 'http://localhost:3000',
        bypass: (req) => req.method === 'GET' ? req.url : undefined,
      },
      '/style.css': 'http://localhost:3000',
    },
  },
})
