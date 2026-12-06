import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import {
  initIosPlatformAttribute,
  isIosWebKitEnvironment,
  resetIosViewportSyncCache,
  syncIosViewportTheme,
} from '../src/core/iosViewport';

interface MockEnvOptions {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  withAndroidBridge?: boolean;
}

function setupMockEnv(opts: MockEnvOptions): { cleanup: () => void } {
  const win = new Window({ url: 'http://localhost/' });
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const mockNavigator = {
    userAgent: opts.userAgent,
    platform: opts.platform,
    maxTouchPoints: opts.maxTouchPoints,
  };

  Object.defineProperty(win, 'navigator', {
    configurable: true,
    value: mockNavigator,
  });

  if (opts.withAndroidBridge) {
    (win as unknown as { AndroidSystemBars?: { setTheme: (bgHex: string) => void } }).AndroidSystemBars = {
      setTheme: () => {},
    };
  }

  g.window = win;
  g.document = win.document;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: mockNavigator,
  });

  resetIosViewportSyncCache();

  return {
    cleanup: () => {
      resetIosViewportSyncCache();
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevDocument === undefined) delete g.document;
      else g.document = prevDocument;
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      }
      void win.happyDOM.close();
    },
  };
}

test('平台识别：iPhone、iPad 与 iPadOS 桌面模式均正确标记 data-platform="ios"', () => {
  const cases: MockEnvOptions[] = [
    {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      platform: 'iPhone',
      maxTouchPoints: 5,
    },
    {
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15',
      platform: 'iPad',
      maxTouchPoints: 5,
    },
    {
      // iPadOS 桌面模式 UA 伪装为 Mac，需依赖 MacIntel + maxTouchPoints > 1 识别
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    },
  ];

  for (const c of cases) {
    const { cleanup } = setupMockEnv(c);
    try {
      assert.equal(isIosWebKitEnvironment(), true);
      assert.equal(initIosPlatformAttribute(), true);
      assert.equal(document.documentElement.getAttribute('data-platform'), 'ios');
    } finally {
      cleanup();
    }
  }
});

test('平台隔离：macOS 桌面、Windows 与 Android 环境不打 ios 标记且绝不创建或修改 theme-color', () => {
  const nonIosCases: MockEnvOptions[] = [
    {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    },
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      platform: 'Win32',
      maxTouchPoints: 0,
    },
    {
      // 即使 UA 异常包含 iPhone，只要存在 Android 原生桥接也必须严格隔离
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      platform: 'iPhone',
      maxTouchPoints: 5,
      withAndroidBridge: true,
    },
  ];

  for (const c of nonIosCases) {
    const { cleanup } = setupMockEnv(c);
    try {
      document.body.style.backgroundColor = '#1e1f22';
      assert.equal(isIosWebKitEnvironment(), false);
      assert.equal(initIosPlatformAttribute(), false);
      assert.equal(document.documentElement.getAttribute('data-platform'), null);
      assert.equal(syncIosViewportTheme(), null);
      assert.equal(document.documentElement.style.backgroundColor, '');
      assert.equal(document.head.querySelector('meta[name="theme-color"]'), null);
    } finally {
      cleanup();
    }
  }
});

test('iOS 动态主题同步：读取真实背景色更新 html 背景与 theme-color，同色去重', () => {
  const { cleanup } = setupMockEnv({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    platform: 'iPhone',
    maxTouchPoints: 5,
  });

  try {
    // 1. 书架浅色背景
    document.body.style.backgroundColor = '#f4efe6';
    const first = syncIosViewportTheme();
    assert.equal(first, '#f4efe6');
    assert.equal(document.documentElement.getAttribute('data-platform'), 'ios');
    const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    assert.ok(meta, '应动态创建 meta[name="theme-color"]');
    assert.equal(meta.getAttribute('content'), '#f4efe6');

    // 2. 同色去重验证：监控 setAttribute 次数
    let setCalls = 0;
    const origSetAttr = meta.setAttribute.bind(meta);
    meta.setAttribute = (name: string, value: string) => {
      if (name === 'content') setCalls++;
      origSetAttr(name, value);
    };

    syncIosViewportTheme();
    assert.equal(setCalls, 0, '相同颜色不应重复写入 meta[name="theme-color"]');

    // 3. 进入阅读器切换护眼豆沙绿与夜间深色（任意动态颜色，非硬编码表）
    const readerRoot = document.createElement('div');
    readerRoot.className = 'reader-root';
    readerRoot.style.backgroundColor = 'rgb(204, 232, 207)';
    document.body.appendChild(readerRoot);

    assert.equal(syncIosViewportTheme(), '#cce8cf');
    assert.equal(meta.getAttribute('content'), '#cce8cf');
    assert.equal(setCalls, 1);

    readerRoot.style.backgroundColor = '#1e1f22';
    assert.equal(syncIosViewportTheme(), '#1e1f22');
    assert.equal(meta.getAttribute('content'), '#1e1f22');
    assert.equal(setCalls, 2);

    // 4. 返回书架后自动切回书架背景
    readerRoot.remove();
    assert.equal(syncIosViewportTheme(), '#f4efe6');
    assert.equal(meta.getAttribute('content'), '#f4efe6');
    assert.equal(setCalls, 3);
  } finally {
    cleanup();
  }
});
