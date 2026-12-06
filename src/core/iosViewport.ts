import { readActivePageBackgroundHex } from './androidSystemBars';

let lastSyncedIosHex: string | null = null;

/**
 * 精确识别 iOS（iPhone / iPad / iPod）及 iPadOS 桌面模式（MacIntel + 多点触控），
 * 并严格排除存在 Android 原生桥接的环境，确保 Android 与桌面端零副作用。
 */
export function isIosWebKitEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  if (window.AndroidSystemBars !== undefined) {
    return false;
  }
  const ua = navigator.userAgent ?? '';
  if (/Android|Windows/i.test(ua)) {
    return false;
  }
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return true;
  }
  const platform = navigator.platform ?? '';
  const maxTouchPoints = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0;
  return platform === 'MacIntel' && maxTouchPoints > 1;
}

/**
 * 仅在 iOS / iPadOS 环境下给 <html> 设置 data-platform="ios"。
 */
export function initIosPlatformAttribute(): boolean {
  if (typeof document === 'undefined' || !isIosWebKitEnvironment()) {
    return false;
  }
  document.documentElement.setAttribute('data-platform', 'ios');
  return true;
}

/**
 * 仅在 iOS / iPadOS 环境下，动态读取当前页面实际生效背景色（不硬编码主题映射），
 * 同步更新 documentElement 背景色与 <meta name="theme-color">，并对相同颜色去重。
 */
export function syncIosViewportTheme(preferredEl?: HTMLElement | null): string | null {
  if (typeof document === 'undefined' || !isIosWebKitEnvironment()) {
    return null;
  }

  document.documentElement.setAttribute('data-platform', 'ios');

  const bgHex = readActivePageBackgroundHex(preferredEl);
  if (!bgHex) return null;

  if (bgHex === lastSyncedIosHex) {
    return bgHex;
  }

  document.documentElement.style.backgroundColor = bgHex;

  const head = document.head;
  if (head) {
    let meta = head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      head.appendChild(meta);
    }
    meta.setAttribute('content', bgHex);
  }

  lastSyncedIosHex = bgHex;
  return bgHex;
}

/**
 * 在下一帧 DOM 样式更新完成后同步 iOS 安全区背景色与 theme-color，返回取消函数。
 */
export function scheduleIosViewportSync(preferredEl?: HTMLElement | null): () => void {
  if (typeof window === 'undefined' || !isIosWebKitEnvironment()) {
    return () => {};
  }
  if (typeof window.requestAnimationFrame === 'function') {
    const rafId = window.requestAnimationFrame(() => {
      syncIosViewportTheme(preferredEl);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }
  syncIosViewportTheme(preferredEl);
  return () => {};
}

/** 仅供测试重置去重缓存 */
export function resetIosViewportSyncCache(): void {
  lastSyncedIosHex = null;
}
