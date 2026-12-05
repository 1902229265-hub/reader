import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import {
  normalizeCssColorToHex,
  resetAndroidSystemBarsSyncCache,
  syncAndroidSystemBarsTheme,
} from '../src/core/androidSystemBars';
import {
  APPEARANCE_STORAGE_KEY,
  applyAppearance,
  getAppearance,
  setAppearance,
} from '../src/core/appearance';
import { THEMES } from '../src/reader/useReaderSettings';

function setupDomEnv(withBridge: boolean): {
  calls: string[];
  cleanup: () => void;
  setBodyBg: (bg: string) => void;
} {
  const win = new Window({ url: 'http://localhost/' });
  const calls: string[] = [];

  // 在全局挂载模拟浏览器环境，使用同步 rAF 便于确定性断言
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;

  win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  }) as typeof win.requestAnimationFrame;
  win.cancelAnimationFrame = (() => {}) as typeof win.cancelAnimationFrame;

  if (withBridge) {
    (win as unknown as { AndroidSystemBars?: { setTheme: (bgHex: string) => void } }).AndroidSystemBars = {
      setTheme: (bgHex: string) => {
        calls.push(bgHex);
      },
    };
  }

  g.window = win;
  g.document = win.document;
  resetAndroidSystemBarsSyncCache();

  return {
    calls,
    setBodyBg: (bg: string) => {
      win.document.body.style.backgroundColor = bg;
    },
    cleanup: () => {
      resetAndroidSystemBarsSyncCache();
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevDocument === undefined) delete g.document;
      else g.document = prevDocument;
      void win.happyDOM.close();
    },
  };
}

test('normalizeCssColorToHex：严格规范化有效颜色并拒绝非法/透明值', () => {
  assert.equal(normalizeCssColorToHex('#F4ECD8'), '#f4ecd8');
  assert.equal(normalizeCssColorToHex('#fff'), '#ffffff');
  assert.equal(normalizeCssColorToHex('rgb(204, 232, 207)'), '#cce8cf');
  assert.equal(normalizeCssColorToHex('rgba(30, 31, 34, 1)'), '#1e1f22');
  assert.equal(normalizeCssColorToHex('rgb(244 239 230 / 1)'), '#f4efe6');

  assert.equal(normalizeCssColorToHex('rgba(0, 0, 0, 0)'), null);
  assert.equal(normalizeCssColorToHex('transparent'), null);
  assert.equal(normalizeCssColorToHex('white'), null);
  assert.equal(normalizeCssColorToHex('#12345'), null);
  assert.equal(normalizeCssColorToHex('#12345678'), null);
  assert.equal(normalizeCssColorToHex(''), null);
  assert.equal(normalizeCssColorToHex(null), null);
});

test('前端同步：浅色、深色、护眼（米黄/豆沙绿）主题实时同步且相同颜色去重', () => {
  const { calls, setBodyBg, cleanup } = setupDomEnv(true);
  try {
    // 1. 书架浅色初始化
    setBodyBg('#f4efe6');
    applyAppearance('light');
    assert.deepEqual(calls, ['#f4efe6']);

    // 2. 相同背景色重复同步不应重复调用原生桥接
    syncAndroidSystemBarsTheme();
    assert.deepEqual(calls, ['#f4efe6']);

    // 3. 切换书架深色并验证主题持久化不受影响
    setBodyBg('#1c1915');
    setAppearance('dark');
    assert.equal(window.localStorage.getItem(APPEARANCE_STORAGE_KEY), 'dark');
    assert.equal(getAppearance(), 'dark');
    assert.deepEqual(calls, ['#f4efe6', '#1c1915']);

    // 4. 从书架进入阅读器：依次验证浅色、护眼米黄、护眼豆沙绿、深色、纯黑
    const readerRoot = document.createElement('div');
    readerRoot.className = 'reader-root';
    document.body.appendChild(readerRoot);

    for (const key of ['white', 'sepia', 'green', 'dark', 'black'] as const) {
      readerRoot.style.backgroundColor = THEMES[key].bg;
      syncAndroidSystemBarsTheme();
    }
    assert.deepEqual(calls, [
      '#f4efe6',
      '#1c1915',
      THEMES.white.bg,
      THEMES.sepia.bg,
      THEMES.green.bg,
      THEMES.dark.bg,
      THEMES.black.bg,
    ]);

    // 5. 从阅读器返回书架（卸载 .reader-root）自动恢复同步书架背景色
    readerRoot.remove();
    syncAndroidSystemBarsTheme();
    assert.equal(calls[calls.length - 1], '#1c1915');
  } finally {
    cleanup();
  }
});

test('桌面端与普通浏览器无 AndroidSystemBars 桥接时正常运行且不抛错', () => {
  const { setBodyBg, cleanup } = setupDomEnv(false);
  try {
    setBodyBg('#f4efe6');
    assert.doesNotThrow(() => {
      applyAppearance('light');
      setAppearance('dark');
      const hex = syncAndroidSystemBarsTheme();
      assert.equal(hex, '#f4efe6');
    });
    assert.equal(window.localStorage.getItem(APPEARANCE_STORAGE_KEY), 'dark');
    assert.equal(getAppearance(), 'dark');
  } finally {
    cleanup();
  }
});
