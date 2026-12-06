import { scheduleAndroidSystemBarsSync } from './androidSystemBars';
import { scheduleIosViewportSync } from './iosViewport';

export type AppearanceMode = 'light' | 'dark';

export const APPEARANCE_STORAGE_KEY = 'app-appearance';

export const APPEARANCE_LABELS: Record<AppearanceMode, string> = {
  light: '浅色',
  dark: '深色',
};

/** 兼容旧版缓存：若读到 'system' 或无效值，自动降级为 'light' */
function parseAppearance(raw: string | null): AppearanceMode {
  return raw === 'dark' ? 'dark' : 'light';
}

export function getAppearance(): AppearanceMode {
  try {
    return parseAppearance(window.localStorage.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return 'light';
  }
}

export function applyAppearance(mode: AppearanceMode): void {
  document.documentElement.setAttribute('data-appearance', mode);
  scheduleAndroidSystemBarsSync();
  scheduleIosViewportSync();
}

export function setAppearance(mode: AppearanceMode): void {
  applyAppearance(mode);
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, mode);
  } catch {
    // 忽略隐私模式等存储限制
  }
}

export function nextAppearance(mode: AppearanceMode): AppearanceMode {
  return mode === 'light' ? 'dark' : 'light';
}

/** 监听其他窗口/标签页对外观设置的修改并同步应用 */
export function subscribeAppearance(onChange: (mode: AppearanceMode) => void): () => void {
  function handleStorage(e: StorageEvent) {
    if (e.key !== null && e.key !== APPEARANCE_STORAGE_KEY) return;
    const mode = parseAppearance(e.newValue);
    applyAppearance(mode);
    onChange(mode);
  }

  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener('storage', handleStorage);
  };
}
