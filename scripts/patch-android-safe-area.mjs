import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const START_MARKER = '// >>> BILINGUAL_READER_SAFE_AREA_PATCH_START';
export const END_MARKER = '// <<< BILINGUAL_READER_SAFE_AREA_PATCH_END';
export const CALL_START_MARKER = '// >>> BILINGUAL_READER_SAFE_AREA_CALL_START';
export const CALL_END_MARKER = '// <<< BILINGUAL_READER_SAFE_AREA_CALL_END';

export const REQUIRED_IMPORTS = [
  'android.content.res.Configuration',
  'android.graphics.Color',
  'android.os.Bundle',
  'android.view.View',
  'androidx.core.graphics.Insets',
  'androidx.core.view.ViewCompat',
  'androidx.core.view.WindowInsetsCompat',
  'androidx.core.view.WindowInsetsControllerCompat',
];

const DEFAULT_JAVA_ROOT = path.join('src-tauri', 'gen', 'android', 'app', 'src', 'main', 'java');

/**
 * 将 Kotlin 源码中的单行注释、支持嵌套的多行块注释与字符串/字符字面量替换为等长空格，
 * 以便安全进行结构锚点定位与花括号配对，避免被注释或字符串误导。
 */
function maskKotlinCode(source) {
  const chars = Array.from(source);
  const len = chars.length;
  const out = new Array(len);
  let i = 0;

  while (i < len) {
    const c = chars[i];
    const next = i + 1 < len ? chars[i + 1] : '';

    // 单行注释 // ...
    if (c === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len && chars[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    // 块注释 /* ... */（Kotlin 支持嵌套块注释）
    if (c === '/' && next === '*') {
      let depth = 1;
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len && depth > 0) {
        if (chars[i] === '/' && i + 1 < len && chars[i + 1] === '*') {
          depth++;
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
        } else if (chars[i] === '*' && i + 1 < len && chars[i + 1] === '/') {
          depth--;
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
        } else {
          out[i] = chars[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      continue;
    }

    // 三引号原始字符串 """ ... """
    if (c === '"' && next === '"' && i + 2 < len && chars[i + 2] === '"') {
      out[i] = ' ';
      out[i + 1] = ' ';
      out[i + 2] = ' ';
      i += 3;
      while (i < len) {
        if (chars[i] === '"' && i + 2 < len && chars[i + 1] === '"' && chars[i + 2] === '"') {
          out[i] = ' ';
          out[i + 1] = ' ';
          out[i + 2] = ' ';
          i += 3;
          break;
        }
        out[i] = chars[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }

    // 普通双引号字符串 "..."
    if (c === '"') {
      out[i] = ' ';
      i++;
      while (i < len) {
        if (chars[i] === '\\' && i + 1 < len) {
          out[i] = ' ';
          out[i + 1] = chars[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        const ch = chars[i];
        out[i] = ch === '\n' ? '\n' : ' ';
        i++;
        if (ch === '"' || ch === '\n') break;
      }
      continue;
    }

    // 字符字面量 '...'
    if (c === "'") {
      out[i] = ' ';
      i++;
      while (i < len) {
        if (chars[i] === '\\' && i + 1 < len) {
          out[i] = ' ';
          out[i + 1] = chars[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        const ch = chars[i];
        out[i] = ch === '\n' ? '\n' : ' ';
        i++;
        if (ch === "'" || ch === '\n') break;
      }
      continue;
    }

    out[i] = c;
    i++;
  }

  return out.join('');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function findMatchingBrace(masked, openBraceIndex) {
  if (masked[openBraceIndex] !== '{') return -1;
  let depth = 0;
  for (let i = openBraceIndex; i < masked.length; i++) {
    if (masked[i] === '{') {
      depth++;
    } else if (masked[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function buildSafeAreaMethodLines(indent) {
  const i1 = indent;
  const i2 = `${indent}  `;
  const i3 = `${indent}    `;
  const i4 = `${indent}      `;
  return [
    `${i1}private fun applySystemBarSafeArea() {`,
    `${i2}val contentView = findViewById<View>(android.R.id.content) ?: return`,
    `${i2}val initialLeft = contentView.paddingLeft`,
    `${i2}val initialTop = contentView.paddingTop`,
    `${i2}val initialRight = contentView.paddingRight`,
    `${i2}val initialBottom = contentView.paddingBottom`,
    ``,
    `${i2}val nightModeFlags = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK`,
    `${i2}val isNightMode = nightModeFlags == Configuration.UI_MODE_NIGHT_YES`,
    `${i2}contentView.setBackgroundColor(`,
    `${i3}if (isNightMode) Color.parseColor("#181818") else Color.parseColor("#FAF8F5")`,
    `${i2})`,
    ``,
    `${i2}val controller = WindowInsetsControllerCompat(window, window.decorView)`,
    `${i2}controller.isAppearanceLightStatusBars = !isNightMode`,
    `${i2}controller.isAppearanceLightNavigationBars = !isNightMode`,
    ``,
    `${i2}ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->`,
    `${i3}val safeInsets = windowInsets.getInsets(`,
    `${i4}WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()`,
    `${i3})`,
    `${i3}view.setPadding(`,
    `${i4}initialLeft + safeInsets.left,`,
    `${i4}initialTop + safeInsets.top,`,
    `${i4}initialRight + safeInsets.right,`,
    `${i4}initialBottom + safeInsets.bottom`,
    `${i3})`,
    `${i3}WindowInsetsCompat.Builder(windowInsets)`,
    `${i4}.setInsets(`,
    `${i4}  WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),`,
    `${i4}  Insets.NONE`,
    `${i4})`,
    `${i4}.build()`,
    `${i2}}`,
    ``,
    `${i2}if (contentView.isAttachedToWindow) {`,
    `${i3}ViewCompat.requestApplyInsets(contentView)`,
    `${i2}} else {`,
    `${i3}contentView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {`,
    `${i4}override fun onViewAttachedToWindow(v: View) {`,
    `${i4}  v.removeOnAttachStateChangeListener(this)`,
    `${i4}  ViewCompat.requestApplyInsets(v)`,
    `${i4}}`,
    ``,
    `${i4}override fun onViewDetachedFromWindow(v: View) = Unit`,
    `${i3}})`,
    `${i2}}`,
    `${i1}}`,
  ];
}

function buildInjectedMethodBlock(indent, includeOnCreate) {
  const lines = [`${indent}${START_MARKER}`];
  if (includeOnCreate) {
    lines.push(
      `${indent}override fun onCreate(savedInstanceState: Bundle?) {`,
      `${indent}  super.onCreate(savedInstanceState)`,
      `${indent}  applySystemBarSafeArea()`,
      `${indent}}`,
      ``,
    );
  }
  lines.push(...buildSafeAreaMethodLines(indent));
  lines.push(`${indent}${END_MARKER}`);
  return lines.join('\n');
}

function buildInjectedCallBlock(indent) {
  return [
    `${indent}${CALL_START_MARKER}`,
    `${indent}applySystemBarSafeArea()`,
    `${indent}${CALL_END_MARKER}`,
  ].join('\n');
}

function analyzeImports(maskedLf) {
  const lines = maskedLf.split('\n');
  const existing = new Set();
  const aliased = [];
  let packageLineIdx = -1;
  let lastImportLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (packageLineIdx === -1 && /^package\s+[A-Za-z0-9_.]+/.test(trimmed)) {
      packageLineIdx = i;
      continue;
    }
    const aliasMatch = /^import\s+([A-Za-z0-9_.]+)\s+as\s+[A-Za-z_][A-Za-z0-9_]*/.exec(trimmed);
    if (aliasMatch) {
      lastImportLineIdx = i;
      aliased.push(aliasMatch[1]);
      continue;
    }
    const importMatch = /^import\s+([A-Za-z0-9_.*]+)\s*;?$/.exec(trimmed);
    if (importMatch) {
      lastImportLineIdx = i;
      existing.add(importMatch[1]);
    }
  }

  for (const req of REQUIRED_IMPORTS) {
    if (aliased.includes(req)) {
      throw new Error(`检测到不支持的 import 别名：${req}，已拒绝修改`);
    }
  }

  const missing = REQUIRED_IMPORTS.filter((req) => !existing.has(req));
  return { missing, packageLineIdx, lastImportLineIdx };
}

function verifyExistingPatchIntegrity(lfSource, maskedLf) {
  const startCount = countOccurrences(lfSource, START_MARKER);
  const endCount = countOccurrences(lfSource, END_MARKER);
  const callStartCount = countOccurrences(lfSource, CALL_START_MARKER);
  const callEndCount = countOccurrences(lfSource, CALL_END_MARKER);

  const anyMarker = startCount + endCount + callStartCount + callEndCount > 0;
  if (!anyMarker) return 'unpatched';

  if (startCount !== 1 || endCount !== 1) {
    throw new Error('检测到残缺或重复的安全区补丁标记，拒绝覆盖原文件');
  }
  const startIdx = lfSource.indexOf(START_MARKER);
  const endIdx = lfSource.indexOf(END_MARKER);
  if (startIdx >= endIdx) {
    throw new Error('安全区补丁起止标记顺序异常，拒绝覆盖原文件');
  }

  if (callStartCount !== callEndCount || callStartCount > 1) {
    throw new Error('检测到残缺或重复的 onCreate 调用补丁标记，拒绝覆盖原文件');
  }
  if (callStartCount === 1) {
    const callStartIdx = lfSource.indexOf(CALL_START_MARKER);
    const callEndIdx = lfSource.indexOf(CALL_END_MARKER);
    if (callStartIdx >= callEndIdx) {
      throw new Error('onCreate 调用补丁标记顺序异常，拒绝覆盖原文件');
    }
    const callSnippet = lfSource.slice(callStartIdx, callEndIdx);
    if (!callSnippet.includes('applySystemBarSafeArea()')) {
      throw new Error('onCreate 调用补丁内容缺失关键调用，拒绝覆盖原文件');
    }
  }

  const patchBlock = lfSource.slice(startIdx, endIdx);
  const requiredTokens = [
    'private fun applySystemBarSafeArea()',
    'initialLeft',
    'initialTop',
    'WindowInsetsCompat.Type.systemBars()',
    'WindowInsetsCompat.Type.displayCutout()',
    'WindowInsetsCompat.Builder(windowInsets)',
    'Insets.NONE',
    'ViewCompat.requestApplyInsets',
  ];
  for (const token of requiredTokens) {
    if (!patchBlock.includes(token)) {
      throw new Error(`已有安全区补丁缺少关键逻辑（${token}），拒绝覆盖原文件`);
    }
  }
  if (patchBlock.includes('WindowInsetsCompat.CONSUMED')) {
    throw new Error('已有安全区补丁包含禁止的 WindowInsetsCompat.CONSUMED');
  }

  const { missing } = analyzeImports(maskedLf);
  if (missing.length > 0) {
    throw new Error(`已有安全区补丁缺少必要 import：${missing.join(', ')}`);
  }

  return 'patched';
}

/**
 * 在内存中完成全部模板解析、import 去重与安全区注入，返回 { content, changed }。
 * 若模板不受支持或存在残缺标记，抛出 Error，绝不写入任何文件。
 */
export function patchMainActivitySource(originalSource) {
  const eol = originalSource.includes('\r\n') ? '\r\n' : '\n';
  const lfSource = originalSource.replace(/\r\n/g, '\n');
  const maskedLf = maskKotlinCode(lfSource);

  const patchState = verifyExistingPatchIntegrity(lfSource, maskedLf);
  if (patchState === 'patched') {
    return { content: originalSource, changed: false };
  }

  const classRegex = /\b(?:(?:public|internal|open|final)\s+)*class\s+MainActivity\b[^{\n]*/g;
  const classMatches = Array.from(maskedLf.matchAll(classRegex));
  if (classMatches.length !== 1) {
    throw new Error(
      `无法唯一识别 MainActivity 类声明（匹配数：${classMatches.length}），拒绝修改`,
    );
  }

  const classMatch = classMatches[0];
  const classDeclStart = classMatch.index;
  const classDeclEnd = classDeclStart + classMatch[0].length;

  // 查找紧随类声明之后的左花括号（允许换行）
  let cursor = classDeclEnd;
  while (cursor < maskedLf.length && /\s/.test(maskedLf[cursor])) {
    cursor++;
  }

  let patchedLf = lfSource;

  if (cursor < maskedLf.length && maskedLf[cursor] === '{') {
    const classOpenBrace = cursor;
    const classCloseBrace = findMatchingBrace(maskedLf, classOpenBrace);
    if (classCloseBrace === -1) {
      throw new Error('MainActivity 类花括号不配对，拒绝修改');
    }

    const classBodyMasked = maskedLf.slice(classOpenBrace + 1, classCloseBrace);
    const onCreateRegex = /\boverride\s+fun\s+onCreate\s*\(/g;
    const onCreateMatches = Array.from(classBodyMasked.matchAll(onCreateRegex));
    if (onCreateMatches.length > 1) {
      throw new Error('MainActivity 中存在多个 onCreate 声明，拒绝修改');
    }

    if (onCreateMatches.length === 1) {
      // 已有 onCreate：安全合并，保留原调用顺序，在 super.onCreate(...) 后插入调用
      const onCreateLocalStart = onCreateMatches[0].index;
      const onCreateAbsStart = classOpenBrace + 1 + onCreateLocalStart;
      const onCreateOpenBrace = maskedLf.indexOf('{', onCreateAbsStart);
      if (onCreateOpenBrace === -1 || onCreateOpenBrace >= classCloseBrace) {
        throw new Error('无法定位 onCreate 函数体左花括号，拒绝修改');
      }
      const onCreateCloseBrace = findMatchingBrace(maskedLf, onCreateOpenBrace);
      if (onCreateCloseBrace === -1 || onCreateCloseBrace >= classCloseBrace) {
        throw new Error('onCreate 函数体花括号不配对，拒绝修改');
      }

      const onCreateBodyMasked = maskedLf.slice(onCreateOpenBrace + 1, onCreateCloseBrace);
      const superMatches = Array.from(
        onCreateBodyMasked.matchAll(/\bsuper\s*\.\s*onCreate\s*\([^)]*\)/g),
      );
      if (superMatches.length !== 1) {
        throw new Error(
          `onCreate 中 super.onCreate 调用数量异常（${superMatches.length}），拒绝修改`,
        );
      }

      const superAbsStart = onCreateOpenBrace + 1 + superMatches[0].index;
      const superAbsEnd = superAbsStart + superMatches[0][0].length;
      const superLineStart = lfSource.lastIndexOf('\n', superAbsStart) + 1;
      const superIndentMatch = /^[ \t]*/.exec(lfSource.slice(superLineStart, superAbsStart));
      const callIndent = superIndentMatch ? superIndentMatch[0] : '    ';

      // 找到 super.onCreate 所在行末尾（包含可选分号/行尾注释）
      let superLineEnd = lfSource.indexOf('\n', superAbsEnd);
      if (superLineEnd === -1) superLineEnd = onCreateCloseBrace;

      const callBlock = `\n${buildInjectedCallBlock(callIndent)}`;
      const methodBlock = `\n${buildInjectedMethodBlock('  ', false)}\n`;

      // 从后往前插入，保持前序偏移量不变
      patchedLf =
        patchedLf.slice(0, classCloseBrace) + methodBlock + patchedLf.slice(classCloseBrace);
      patchedLf = patchedLf.slice(0, superLineEnd) + callBlock + patchedLf.slice(superLineEnd);
    } else {
      // 类有花括号体但无 onCreate：注入完整 onCreate + applySystemBarSafeArea
      const innerContent = lfSource.slice(classOpenBrace + 1, classCloseBrace);
      const methodBlock = buildInjectedMethodBlock('  ', true);
      if (innerContent.trim().length === 0) {
        patchedLf =
          patchedLf.slice(0, classOpenBrace + 1) +
          `\n${methodBlock}\n` +
          patchedLf.slice(classCloseBrace);
      } else {
        patchedLf =
          patchedLf.slice(0, classCloseBrace) +
          `\n${methodBlock}\n` +
          patchedLf.slice(classCloseBrace);
      }
    }
  } else {
    // 无花括号体的单行声明，例如 `class MainActivity : TauriActivity()`
    const methodBlock = buildInjectedMethodBlock('  ', true);
    const trimmedDeclEnd = lfSource.slice(0, classDeclEnd).trimEnd().length;
    patchedLf =
      patchedLf.slice(0, trimmedDeclEnd) +
      ` {\n${methodBlock}\n}` +
      patchedLf.slice(classDeclEnd);
  }

  // 插入缺失的 import（保持去重）
  const patchedMasked = maskKotlinCode(patchedLf);
  const { missing, packageLineIdx, lastImportLineIdx } = analyzeImports(patchedMasked);
  if (missing.length > 0) {
    const lines = patchedLf.split('\n');
    const importLines = missing.map((imp) => `import ${imp}`);
    if (lastImportLineIdx !== -1) {
      lines.splice(lastImportLineIdx + 1, 0, ...importLines);
    } else if (packageLineIdx !== -1) {
      lines.splice(packageLineIdx + 1, 0, '', ...importLines);
    } else {
      lines.unshift(...importLines, '');
    }
    patchedLf = lines.join('\n');
  }

  // 最终完整性自检（写入磁盘前校验）
  const finalMasked = maskKotlinCode(patchedLf);
  const finalState = verifyExistingPatchIntegrity(patchedLf, finalMasked);
  if (finalState !== 'patched') {
    throw new Error('补丁后完整性自检失败，已中止写入');
  }

  const finalContent = eol === '\r\n' ? patchedLf.replace(/\n/g, '\r\n') : patchedLf;
  return { content: finalContent, changed: finalContent !== originalSource };
}

function collectMainActivityFiles(dir, results = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMainActivityFiles(fullPath, results);
    } else if (entry.isFile() && entry.name === 'MainActivity.kt') {
      results.push(fullPath);
    }
  }
  return results;
}

export function patchAndroidSafeArea(searchRoot = path.resolve(process.cwd(), DEFAULT_JAVA_ROOT)) {
  if (!fs.existsSync(searchRoot) || !fs.statSync(searchRoot).isDirectory()) {
    throw new Error(`Android Java 源码目录不存在：${searchRoot}`);
  }

  const matches = collectMainActivityFiles(searchRoot).sort();
  if (matches.length !== 1) {
    throw new Error(
      `预期在 ${searchRoot} 下找到唯一 MainActivity.kt，实际找到 ${matches.length} 个${
        matches.length > 0 ? `：${matches.join(', ')}` : ''
      }`,
    );
  }

  const filePath = matches[0];
  const original = fs.readFileSync(filePath, 'utf8');
  const { content, changed } = patchMainActivitySource(original);

  if (changed) {
    fs.writeFileSync(filePath, content, 'utf8');
  }

  return { filePath, changed };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  try {
    const customRoot = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
    const { filePath, changed } = patchAndroidSafeArea(customRoot);
    console.log(
      changed
        ? `[patch-android-safe-area] 已成功注入安全区适配：${filePath}`
        : `[patch-android-safe-area] 已存在完整安全区补丁（幂等跳过）：${filePath}`,
    );
  } catch (err) {
    console.error(
      `[patch-android-safe-area] 失败：${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
