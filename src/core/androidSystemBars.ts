export interface AndroidSystemBarsBridge {
  setTheme: (bgHex: string) => void;
}

declare global {
  interface Window {
    AndroidSystemBars?: AndroidSystemBarsBridge;
  }
}

let lastSyncedHex: string | null = null;

function toTwoDigitHex(channel: number): string {
  return Math.max(0, Math.min(255, Math.round(channel)))
    .toString(16)
    .padStart(2, '0');
}

/**
 * 将 CSS 颜色字符串（#RRGGBB / #RGB / rgb(...) / rgba(...)）规范化为小写 #rrggbb。
 * 完全透明色（alpha === 0）或非法值返回 null。
 */
export function normalizeCssColorToHex(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hex6 = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
  if (hex6) {
    return `#${hex6[1].toLowerCase()}`;
  }

  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (hex3) {
    const [r, g, b] = hex3[1].toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }

  // 支持逗号分隔 rgb(r, g, b) / rgba(r, g, b, a) 以及空格分隔 rgb(r g b / a)
  const rgbMatch =
    /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*[,\s]\s*([0-9]+(?:\.[0-9]+)?)\s*[,\s]\s*([0-9]+(?:\.[0-9]+)?)(?:\s*[,/]\s*([0-9]+(?:\.[0-9]+)?%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (!rgbMatch) return null;

  const r = Number(rgbMatch[1]);
  const g = Number(rgbMatch[2]);
  const b = Number(rgbMatch[3]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) return null;

  if (rgbMatch[4] !== undefined) {
    const alphaRaw = rgbMatch[4];
    const alpha = alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw);
    if (!Number.isFinite(alpha) || alpha <= 0) return null;
  }

  return `#${toTwoDigitHex(r)}${toTwoDigitHex(g)}${toTwoDigitHex(b)}`;
}

function readElementBackgroundHex(el: HTMLElement | null): string | null {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null;
  }
  const computed = window.getComputedStyle(el);
  const fromBg = normalizeCssColorToHex(computed.backgroundColor);
  if (fromBg) return fromBg;

  // 若计算样式尚未解析出实色（例如测试环境），回退读取元素当前生效的主题 CSS 变量
  const fromReaderVar = normalizeCssColorToHex(
    el.style.getPropertyValue('--bg') || computed.getPropertyValue('--bg'),
  );
  if (fromReaderVar) return fromReaderVar;

  const fromShelfVar = normalizeCssColorToHex(
    el.style.getPropertyValue('--bs-bg') || computed.getPropertyValue('--bs-bg'),
  );
  if (fromShelfVar) return fromShelfVar;

  return null;
}

/**
 * 读取当前页面实际生效的背景色并规范化为 #rrggbb。
 * 优先读取阅读器根节点（若正在阅读），其次书架页、body、documentElement。
 */
export function readActivePageBackgroundHex(preferredEl?: HTMLElement | null): string | null {
  if (typeof document === 'undefined') return null;

  const candidates: Array<HTMLElement | null> = [
    preferredEl ?? null,
    document.querySelector<HTMLElement>('.reader-root'),
    document.querySelector<HTMLElement>('.bookshelf-page'),
    document.body,
    document.documentElement,
  ];

  for (const el of candidates) {
    const hex = readElementBackgroundHex(el);
    if (hex) return hex;
  }
  return null;
}

/**
 * 读取当前页面真实背景色并同步给 Android 原生系统栏桥接（若存在）。
 * 桌面端与普通浏览器中 window.AndroidSystemBars 不存在时静默跳过，不抛错。
 */
export function syncAndroidSystemBarsTheme(preferredEl?: HTMLElement | null): string | null {
  if (typeof window === 'undefined') return null;

  const bgHex = readActivePageBackgroundHex(preferredEl);
  if (!bgHex) return null;

  const bridge = window.AndroidSystemBars;
  if (!bridge || typeof bridge.setTheme !== 'function') {
    return bgHex;
  }

  if (bgHex === lastSyncedHex) {
    return bgHex;
  }

  try {
    bridge.setTheme(bgHex);
    lastSyncedHex = bgHex;
  } catch {
    // 桥接异常时静默降级，不影响前端主题与阅读体验
  }
  return bgHex;
}

/**
 * 在下一帧 DOM 样式更新完成后同步系统栏主题，返回取消函数。
 */
export function scheduleAndroidSystemBarsSync(preferredEl?: HTMLElement | null): () => void {
  if (typeof window === 'undefined') return () => {};
  if (typeof window.requestAnimationFrame === 'function') {
    const rafId = window.requestAnimationFrame(() => {
      syncAndroidSystemBarsTheme(preferredEl);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }
  syncAndroidSystemBarsTheme(preferredEl);
  return () => {};
}

/** 仅供测试重置去重缓存 */
export function resetAndroidSystemBarsSyncCache(): void {
  lastSyncedHex = null;
}
