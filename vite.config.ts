import fs from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { createAiProxyMiddleware } from './vite-ai-proxy.ts'

const isTauri = Boolean(process.env.TAURI_ENV_PLATFORM)
const DEV_PORT = 5173

const PDFJS_STATIC_DIRS = ['cmaps', 'standard_fonts'] as const

/**
 * 将 node_modules/pdfjs-dist 下的 cmaps 与 standard_fonts 在开发时按需映射、
 * 构建时复制到 dist/pdfjs/（不提交进 git，不进入 PWA 预缓存，Tauri 直接读取 dist/）。
 */
function pdfjsStaticAssetsPlugin(): Plugin {
  let rootDir = process.cwd()
  let outDir = 'dist'

  return {
    name: 'pdfjs-static-assets',
    configResolved(config) {
      rootDir = config.root
      outDir = config.build.outDir
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = (req.url ?? '').split('?')[0] ?? ''
        const prefix = '/pdfjs/'
        if (!rawUrl.startsWith(prefix)) {
          next()
          return
        }
        const rel = decodeURIComponent(rawUrl.slice(prefix.length))
        const firstSeg = rel.split('/')[0]
        if (!PDFJS_STATIC_DIRS.includes(firstSeg as (typeof PDFJS_STATIC_DIRS)[number])) {
          next()
          return
        }
        const baseDir = path.resolve(rootDir, 'node_modules/pdfjs-dist', firstSeg)
        const target = path.resolve(rootDir, 'node_modules/pdfjs-dist', rel)
        if (!target.startsWith(baseDir + path.sep) && target !== baseDir) {
          res.statusCode = 403
          res.end('Forbidden')
          return
        }
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          next()
          return
        }
        res.setHeader('Content-Type', 'application/octet-stream')
        fs.createReadStream(target).pipe(res)
      })
    },
    closeBundle() {
      const distAbs = path.resolve(rootDir, outDir)
      for (const dir of PDFJS_STATIC_DIRS) {
        const src = path.resolve(rootDir, 'node_modules/pdfjs-dist', dir)
        const dest = path.resolve(distAbs, 'pdfjs', dir)
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          fs.cpSync(src, dest, { recursive: true })
        }
      }
    },
  }
}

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
    pdfjsStaticAssetsPlugin(),
    react(),
    ...(!isTauri
      ? [
          VitePWA({
            registerType: 'autoUpdate',
            workbox: {
              // 词表与 pdf.js 的 worker/cmaps/standard_fonts 按需加载，不进入 PWA 安装期预缓存
              globIgnores: ['**/data/**', '**/pdfjs/**', '**/pdf.worker*'],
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
