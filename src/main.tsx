import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { subscribeAppearance } from './core/appearance'
import { checkTextDecoderSupport } from './core/parsers/txt'

subscribeAppearance(() => {})

// 供开发者控制台在 Windows WebView2 / macOS WKWebView 中实测各编码标签支持情况
;(window as Window & { __checkEncodings?: typeof checkTextDecoderSupport }).__checkEncodings =
  checkTextDecoderSupport

if (import.meta.env.DEV) {
  void import('./translate/devTest')
  void import('./vocab/devTest')
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
