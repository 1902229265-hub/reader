import { normalizeCssColorToHex, readActivePageBackgroundHex } from './androidSystemBars';

let lastSyncedIosHex: string | null = null;
let activeSyncSeq = 0;
let activeRafId: number | null = null;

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
 * 优先直接读取阅读器根节点的自定义变量 --bg（目标色，不受 250ms background-color 过渡插值影响），
 * 避免过渡期间采样到中间色；非阅读器页面（书架/生词本/备份无根背景过渡）回退至实时计算背景色。
 */
function readIosTargetBackgroundHex(preferredEl?: HTMLElement | null): string | null {
  if (typeof document === 'undefined') return null;

  const readerCandidates: Array<HTMLElement | null> = [
    preferredEl ?? null,
    document.querySelector<HTMLElement>('.reader-root'),
  ];
  for (const el of readerCandidates) {
    if (!el) continue;
    const inlineVar = normalizeCssColorToHex(el.style.getPropertyValue('--bg'));
    if (inlineVar) return inlineVar;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computedVar = normalizeCssColorToHex(
        window.getComputedStyle(el).getPropertyValue('--bg'),
      );
      if (computedVar) return computedVar;
    }
  }

  return readActivePageBackgroundHex(preferredEl);
}

/**
 * 仅在 iOS / iPadOS 环境下，动态读取当前页面目标背景色（不硬编码主题映射），
 * 同步更新 documentElement 背景色与 <meta name="theme-color">，并对相同颜色去重。
 */
export function syncIosViewportTheme(preferredEl?: HTMLElement | null): string | null {
  if (typeof document === 'undefined' || !isIosWebKitEnvironment()) {
    return null;
  }

  document.documentElement.setAttribute('data-platform', 'ios');

  const bgHex = readIosTargetBackgroundHex(preferredEl);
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
 * 在下一帧 DOM 样式更新完成后同步 iOS 安全区背景色与 theme-color，返回仅作用于当次调度的取消函数。
 * 连续调度时自动取消旧的未执行帧，且旧取消函数不会误取消后续新调度。
 */
export function scheduleIosViewportSync(preferredEl?: HTMLElement | null): () => void {
  if (typeof window === 'undefined' || !isIosWebKitEnvironment()) {
    return () => {};
  }

  if (activeRafId !== null && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(activeRafId);
    activeRafId = null;
  }

  const seq = ++activeSyncSeq;

  if (typeof window.requestAnimationFrame === 'function') {
    const rafId = window.requestAnimationFrame(() => {
      if (seq !== activeSyncSeq) return;
      activeRafId = null;
      syncIosViewportTheme(preferredEl);
    });
    activeRafId = rafId;
    return () => {
      if (seq !== activeSyncSeq) return;
      if (activeRafId === rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
        activeRafId = null;
      }
      activeSyncSeq++;
    };
  }

  syncIosViewportTheme(preferredEl);
  return () => {};
}

/** 仅供测试重置去重缓存与调度状态 */
export function resetIosViewportSyncCache(): void {
  if (
    activeRafId !== null &&
    typeof window !== 'undefined' &&
    typeof window.cancelAnimationFrame === 'function'
  ) {
    window.cancelAnimationFrame(activeRafId);
  }
  activeRafId = null;
  activeSyncSeq = 0;
  lastSyncedIosHex = null;
}
