import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CALL_START_MARKER,
  END_MARKER,
  REQUIRED_IMPORTS,
  START_MARKER,
  WEBVIEW_CALL_START_MARKER,
  patchAndroidSafeArea,
  patchMainActivitySource,
} from '../scripts/patch-android-safe-area.mjs';

const SCRIPT_PATH = path.resolve(process.cwd(), 'scripts', 'patch-android-safe-area.mjs');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeNestedMainActivity(rootDir: string, pkgSegments: string[], content: string): string {
  const dir = path.join(rootDir, ...pkgSegments);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'MainActivity.kt');
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function assertSafeAreaLogicInvariants(content: string): void {
  assert.ok(content.includes('val initialLeft = contentView.paddingLeft'));
  assert.ok(content.includes('val initialTop = contentView.paddingTop'));
  assert.ok(content.includes('val initialRight = contentView.paddingRight'));
  assert.ok(content.includes('val initialBottom = contentView.paddingBottom'));
  assert.ok(content.includes('initialLeft + safeInsets.left'));
  assert.ok(content.includes('initialTop + safeInsets.top'));
  assert.ok(content.includes('initialRight + safeInsets.right'));
  assert.ok(content.includes('initialBottom + safeInsets.bottom'));
  assert.ok(
    content.includes('WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()'),
  );
  assert.ok(content.includes('WindowInsetsCompat.Builder(windowInsets)'));
  assert.ok(content.includes('Insets.NONE'));
  assert.ok(content.includes('contentView.isAttachedToWindow'));
  assert.ok(content.includes('ViewCompat.requestApplyInsets'));
  assert.ok(content.includes('Configuration.UI_MODE_NIGHT_MASK'));
  assert.ok(content.includes('ColorUtils.calculateLuminance(bgColor)'));
  assert.ok(content.includes('isAppearanceLightStatusBars'));
  assert.ok(content.includes('isAppearanceLightNavigationBars'));
  assert.ok(content.includes('Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q'));
  assert.ok(content.includes('window.isNavigationBarContrastEnforced = false'));
  assert.ok(content.includes('private inner class AndroidSystemBarsBridge'));
  assert.ok(content.includes('@JavascriptInterface'));
  assert.ok(content.includes('fun setTheme(bgHex: String?)'));
  assert.ok(content.includes('Regex("^#[0-9a-fA-F]{6}$")'));
  assert.ok(content.includes('runOnUiThread'));
  assert.ok(
    content.includes('addJavascriptInterface(AndroidSystemBarsBridge(), "AndroidSystemBars")'),
  );
  assert.ok(
    !content.includes('WindowInsetsCompat.CONSUMED'),
    '禁止返回 WindowInsetsCompat.CONSUMED，以免破坏 IME 软键盘 Insets',
  );
}

test('1. 不含 onCreate 的标准 MainActivity.kt（无花括号单行 & 空花括号）正常注入安全区逻辑', () => {
  const braceless = `package com.bilingual.reader.debug\n\nclass MainActivity : TauriActivity()\n`;
  const res1 = patchMainActivitySource(braceless);
  assert.equal(res1.changed, true);
  assert.equal(res1.content.match(/override fun onCreate\(/g)?.length, 1);
  assert.equal(res1.content.match(/super\.onCreate\(/g)?.length, 1);
  assertSafeAreaLogicInvariants(res1.content);

  const emptyBraces = `package com.bilingual.reader.debug\n\nclass MainActivity : TauriActivity() {}\n`;
  const res2 = patchMainActivitySource(emptyBraces);
  assert.equal(res2.changed, true);
  assert.equal(res2.content.match(/override fun onCreate\(/g)?.length, 1);
  assertSafeAreaLogicInvariants(res2.content);
});

test('2. 已含 onCreate（带 enableEdgeToEdge 与 super.onCreate）安全合并且保留原调用顺序', () => {
  const withOnCreate = [
    'package com.bilingual.reader.debug',
    '',
    'import android.os.Bundle',
    'import androidx.activity.enableEdgeToEdge',
    '',
    'class MainActivity : TauriActivity() {',
    '  override fun onCreate(savedInstanceState: Bundle?) {',
    '    enableEdgeToEdge()',
    '    super.onCreate(savedInstanceState)',
    '  }',
    '}',
    '',
  ].join('\n');

  const { content, changed } = patchMainActivitySource(withOnCreate);
  assert.equal(changed, true);
  assert.equal(content.match(/override fun onCreate\(/g)?.length, 1);
  assert.equal(content.match(/super\.onCreate\(/g)?.length, 1);
  assert.equal(content.match(/enableEdgeToEdge\(\)/g)?.length, 1);
  assert.ok(content.includes(CALL_START_MARKER));

  const idxEdge = content.indexOf('enableEdgeToEdge()');
  const idxSuper = content.indexOf('super.onCreate(savedInstanceState)');
  const idxApply = content.indexOf('applySystemBarSafeArea()');
  assert.ok(idxEdge > 0 && idxSuper > idxEdge && idxApply > idxSuper, '调用顺序应保持 enableEdgeToEdge -> super.onCreate -> applySystemBarSafeArea');
  assertSafeAreaLogicInvariants(content);
});

test('3. 已存在部分或全部 import 时严格去重；检测到不支持的 import 别名时拒绝修改', () => {
  const partialImports = [
    'package com.bilingual.reader.debug',
    '',
    'import android.os.Bundle',
    'import android.view.View',
    'import androidx.core.view.ViewCompat',
    '',
    'class MainActivity : TauriActivity()',
    '',
  ].join('\n');

  const { content } = patchMainActivitySource(partialImports);
  for (const imp of REQUIRED_IMPORTS) {
    const matches = content.match(new RegExp(`^import ${imp.replace(/\./g, '\\.')}$`, 'gm'));
    assert.equal(matches?.length, 1, `import ${imp} 应恰好出现一次`);
  }

  const aliasedImport = [
    'package com.bilingual.reader.debug',
    'import android.view.View as AndroidView',
    'class MainActivity : TauriActivity()',
  ].join('\n');
  assert.throws(() => patchMainActivitySource(aliasedImport), /import 别名/);
});

test('4. 不同 Android 包名与多层嵌套目录递归定位成功', () => {
  const tmp = makeTempDir('patch-safe-area-nested-');
  try {
    const filePath = writeNestedMainActivity(
      tmp,
      ['org', 'example', 'deep', 'nested', 'app'],
      'package org.example.deep.nested.app\n\nclass MainActivity : TauriActivity()\n',
    );
    const res = patchAndroidSafeArea(tmp);
    assert.equal(res.filePath, filePath);
    assert.equal(res.changed, true);
    const written = fs.readFileSync(filePath, 'utf8');
    assert.ok(written.startsWith('package org.example.deep.nested.app\n'));
    assertSafeAreaLogicInvariants(written);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. 严格保留 Windows CRLF 与 Linux LF 换行符', () => {
  const crlfSource =
    'package com.bilingual.reader.debug\r\n\r\nclass MainActivity : TauriActivity()\r\n';
  const crlfRes = patchMainActivitySource(crlfSource);
  assert.ok(crlfRes.content.includes('\r\n'));
  assert.equal(crlfRes.content.replace(/\r\n/g, '').includes('\n'), false, 'CRLF 文件不应混入裸 LF');

  const lfSource = 'package com.bilingual.reader.debug\n\nclass MainActivity : TauriActivity()\n';
  const lfRes = patchMainActivitySource(lfSource);
  assert.equal(lfRes.content.includes('\r\n'), false, 'LF 文件不应混入 CRLF');
});

test('6. 重复执行幂等验证：第二次执行字节级完全不变且 CLI 返回 0', () => {
  const tmp = makeTempDir('patch-safe-area-idempotent-');
  try {
    const filePath = writeNestedMainActivity(
      tmp,
      ['com', 'bilingual', 'reader', 'debug'],
      [
        'package com.bilingual.reader.debug',
        '',
        'import android.os.Bundle',
        'import androidx.activity.enableEdgeToEdge',
        '',
        'class MainActivity : TauriActivity() {',
        '  override fun onCreate(savedInstanceState: Bundle?) {',
        '    enableEdgeToEdge()',
        '    super.onCreate(savedInstanceState)',
        '  }',
        '}',
        '',
      ].join('\n'),
    );

    execFileSync(process.execPath, [SCRIPT_PATH, tmp], { encoding: 'utf8' });
    const afterFirst = fs.readFileSync(filePath);

    const secondOutput = execFileSync(process.execPath, [SCRIPT_PATH, tmp], { encoding: 'utf8' });
    const afterSecond = fs.readFileSync(filePath);

    assert.equal(Buffer.compare(afterFirst, afterSecond), 0, '第二次执行后文件字节必须完全一致');
    assert.ok(secondOutput.includes('幂等跳过'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. 异常场景（缺失文件、多文件、非法模板、残缺标记）均非零失败且不修改原文件', () => {
  // 7a. 缺失文件
  const emptyDir = makeTempDir('patch-safe-area-empty-');
  try {
    assert.throws(() => patchAndroidSafeArea(emptyDir), /实际找到 0 个/);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // 7b. 多个匹配文件
  const multiDir = makeTempDir('patch-safe-area-multi-');
  try {
    const srcA = 'package com.a\nclass MainActivity : TauriActivity()\n';
    const srcB = 'package com.b\nclass MainActivity : TauriActivity()\n';
    const fileA = writeNestedMainActivity(multiDir, ['com', 'a'], srcA);
    const fileB = writeNestedMainActivity(multiDir, ['com', 'b'], srcB);
    assert.throws(() => patchAndroidSafeArea(multiDir), /实际找到 2 个/);
    assert.equal(fs.readFileSync(fileA, 'utf8'), srcA);
    assert.equal(fs.readFileSync(fileB, 'utf8'), srcB);
  } finally {
    fs.rmSync(multiDir, { recursive: true, force: true });
  }

  // 7c. 非法模板结构（无 MainActivity 类，仅注释中提及）
  const invalidDir = makeTempDir('patch-safe-area-invalid-');
  try {
    const invalidSrc = 'package com.a\n// class MainActivity : TauriActivity()\nclass OtherActivity\n';
    const filePath = writeNestedMainActivity(invalidDir, ['com', 'a'], invalidSrc);
    assert.throws(() => patchAndroidSafeArea(invalidDir), /无法唯一识别 MainActivity/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), invalidSrc);
  } finally {
    fs.rmSync(invalidDir, { recursive: true, force: true });
  }

  // 7d. 残缺补丁标记（有 START 无 END）
  const partialDir = makeTempDir('patch-safe-area-partial-');
  try {
    const partialSrc = `package com.a\nclass MainActivity : TauriActivity() {\n  ${START_MARKER}\n}\n`;
    const filePath = writeNestedMainActivity(partialDir, ['com', 'a'], partialSrc);
    assert.throws(() => patchAndroidSafeArea(partialDir), /残缺或重复的安全区补丁标记/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), partialSrc);
  } finally {
    fs.rmSync(partialDir, { recursive: true, force: true });
  }

  // 7e. 标记完整但缺失关键逻辑（防止半截补丁被误判幂等通过）
  const brokenPatchSrc = `package com.a\nclass MainActivity : TauriActivity() {\n  ${START_MARKER}\n  // broken\n  ${END_MARKER}\n}\n`;
  assert.throws(() => patchMainActivitySource(brokenPatchSrc), /缺少关键逻辑/);

  // 7f. 残缺的 onWebViewCreate 桥接标记必须报错且不修改原文件
  const brokenWvDir = makeTempDir('patch-safe-area-broken-wv-');
  try {
    const brokenWvSrc = `package com.a\nclass MainActivity : TauriActivity() {\n  ${WEBVIEW_CALL_START_MARKER}\n}\n`;
    const filePath = writeNestedMainActivity(brokenWvDir, ['com', 'a'], brokenWvSrc);
    assert.throws(() => patchAndroidSafeArea(brokenWvDir), /残缺或重复/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), brokenWvSrc);
  } finally {
    fs.rmSync(brokenWvDir, { recursive: true, force: true });
  }
});

test('8. 已存在 onWebViewCreate 时安全合并且保留原逻辑，不重复声明 override', () => {
  const withWebViewCreate = [
    'package com.bilingual.reader.debug',
    '',
    'import android.os.Bundle',
    'import android.webkit.WebView',
    'import androidx.activity.enableEdgeToEdge',
    '',
    'class MainActivity : TauriActivity() {',
    '  override fun onCreate(savedInstanceState: Bundle?) {',
    '    enableEdgeToEdge()',
    '    super.onCreate(savedInstanceState)',
    '  }',
    '',
    '  override fun onWebViewCreate(customWebView: WebView) {',
    '    super.onWebViewCreate(customWebView)',
    '    customWebView.settings.builtInZoomControls = false',
    '  }',
    '}',
    '',
  ].join('\n');

  const { content, changed } = patchMainActivitySource(withWebViewCreate);
  assert.equal(changed, true);
  assert.equal(content.match(/override fun onWebViewCreate\(/g)?.length, 1);
  assert.equal(content.match(/super\.onWebViewCreate\(/g)?.length, 1);
  assert.ok(content.includes(WEBVIEW_CALL_START_MARKER));
  assert.ok(
    content.includes(
      'customWebView.addJavascriptInterface(AndroidSystemBarsBridge(), "AndroidSystemBars")',
    ),
  );
  assert.ok(content.includes('customWebView.settings.builtInZoomControls = false'));

  // 合并顺序：super.onWebViewCreate -> addJavascriptInterface -> 原有后续代码
  const idxSuper = content.indexOf('super.onWebViewCreate(customWebView)');
  const idxBridge = content.indexOf('customWebView.addJavascriptInterface(');
  const idxExisting = content.indexOf('customWebView.settings.builtInZoomControls = false');
  assert.ok(idxSuper > 0 && idxBridge > idxSuper && idxExisting > idxBridge);

  assertSafeAreaLogicInvariants(content);

  // 合并后的结果再次执行必须幂等
  const second = patchMainActivitySource(content);
  assert.equal(second.changed, false);
  assert.equal(second.content, content);
});
