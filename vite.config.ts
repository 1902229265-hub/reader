import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { createAiProxyMiddleware } from './vite-ai-proxy.ts'

const isTauri = Boolean(process.env.TAURI_ENV_PLATFORM)
const DEV_PORT = 5173

// https://vite.dev/config/
export default defineConfig({
  clearScreen: false,
  server: {
    port: DEV_PORT,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  plugins: [
    {
      name: 'constrained-ai-dev-proxy',
      configureServer(server) {
        server.middlewares.use(createAiProxyMiddleware({ port: DEV_PORT }))
      },
    },
    react(),
    ...(!isTauri
      ? [
          VitePWA({
            registerType: 'autoUpdate',
            workbox: {
              // 词表文件较大，不在安装时预缓存，仅在首次使用时按需 fetch 并存入 IndexedDB
              globIgnores: ['**/data/**'],
              navigateFallbackDenylist: [/^\/api\//],
            },
            includeAssets: [
              'favicon.svg',
              'apple-touch-icon.png',
              'pwa-192x192.png',
              'pwa-512x512.png',
              'pwa-512x512-maskable.png',
            ],
            manifest: {
              name: '双语学习阅读器',
              short_name: '双语阅读器',
              description: '支持多格式导入、连续滚动、双语对照与生词注释的 PWA 电子书阅读器',
              lang: 'zh-CN',
              start_url: '/',
              scope: '/',
              theme_color: '#f4ecd8',
              background_color: '#f4ecd8',
              display: 'standalone',
              icons: [
                {
                  src: 'pwa-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
                {
                  src: 'pwa-512x512.png',
                  sizes: '512x512',
                  type: 'image/png',
                  purpose: 'any',
                },
                {
                  src: 'pwa-512x512-maskable.png',
                  sizes: '512x512',
                  type: 'image/png',
                  purpose: 'maskable',
                },
              ],
            },
          }),
        ]
      : []),
  ],
})
