import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const server = `http://127.0.0.1:${process.env.PORT || process.env.APP_PORT || 8080}`

export default defineConfig({
  root: 'web',
  // Relative addresses, so that one build works under any sub-path.
  base: './',
  plugins: [react(), tailwindcss()],
  // Nothing is put into the page as a data: address, because the security policy does not allow it for fonts.
  build: { outDir: '../dist/web', emptyOutDir: true, assetsInlineLimit: 0 },
  server: { port: 5173, strictPort: true, proxy: { '/api': server, '/health': server } },
})
