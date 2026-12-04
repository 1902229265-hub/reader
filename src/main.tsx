import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { subscribeAppearance } from './core/appearance'

subscribeAppearance(() => {})

if (import.meta.env.DEV) {
  void import('./translate/devTest')
  void import('./vocab/devTest')
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
