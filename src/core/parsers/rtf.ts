import { sha256Hex, stripBookExtension } from './common';
import { buildBookFromText } from './textToBook';
import type { ParsedBook } from './types';

/** 需要跳过整个内容的目的地控制字 */
const SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'footer',
  'headerl',
  'headerr',
  'headerf',
  'footerl',
  'footerr',
  'footerf',
  'fldinst',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'mmathpr',
  'generator',
  'xmlnstbl',
  'themedata',
  'colorschememapping',
  'latentstyles',
  'datastore',
  'bkmkstart',
  'bkmkend',
  'xe',
  'tc',
  'rxe',
]);

/** 常见 RTF \ansicpg 代码页到 WHATWG TextDecoder 标签映射 */
const CODEPAGE_MAP: Record<number, string> = {
  936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  65001: 'utf-8',
};

interface RtfGroupState {
  uc: number;
  skip: boolean;
}

function hexVal(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/**
 * 最小手写 RTF 纯文本提取器：
 * - O(n) 单遍扫描，对括号不匹配、截断等畸形输入健壮且保证终止；
 * - 连续 \'hh 字节先累积再按当前 \ansicpg 代码页整体解码；
 * - \uN 支持有符号 16 位负数还原与 \ucN 替代字符跳过。
 */
export function extractRtfText(bytes: Uint8Array): string {
  const len = bytes.length;
  const out: string[] = [];
  const stack: RtfGroupState[] = [{ uc: 1, skip: false }];

  let codePage = 'windows-1252';
  let decoderCacheLabel = '';
  let decoderCache: TextDecoder | null = null;

  const getDecoder = (label: string): TextDecoder => {
    if (decoderCache && decoderCacheLabel === label) return decoderCache;
    try {
      decoderCache = new TextDecoder(label, { fatal: false });
      decoderCacheLabel = label;
    } catch {
      decoderCache = new TextDecoder('windows-1252', { fatal: false });
      decoderCacheLabel = 'windows-1252';
    }
    return decoderCache;
  };

  let hexBuf: number[] = [];
  let skipNextChars = 0;
  let ignorableGroupPending = false;

  const currentState = (): RtfGroupState => stack[stack.length - 1];

  const flushHex = () => {
    if (hexBuf.length === 0) return;
    if (!currentState().skip) {
      const dec = getDecoder(codePage);
      out.push(dec.decode(new Uint8Array(hexBuf)));
    }
    hexBuf = [];
  };

  let i = 0;
  while (i < len) {
    const ch = bytes[i];

    // 组开始 {
    if (ch === 0x7b /* { */) {
      flushHex();
      const parent = currentState();
      stack.push({ uc: parent.uc, skip: parent.skip });
      ignorableGroupPending = false;
      i++;
      continue;
    }

    // 组结束 }
    if (ch === 0x7d /* } */) {
      flushHex();
      if (stack.length > 1) {
        stack.pop();
      }
      ignorableGroupPending = false;
      skipNextChars = 0;
      i++;
      continue;
    }

    // 原始换行符在 RTF 中仅用于源码排版，不代表内容换行
    if (ch === 0x0d /* \r */ || ch === 0x0a /* \n */) {
      i++;
      continue;
    }

    // 控制序列 \...
    if (ch === 0x5c /* \ */) {
      i++;
      if (i >= len) break;

      const next = bytes[i];

      // 十六进制字节 \'hh
      if (next === 0x27 /* ' */) {
        i++;
        if (i + 1 < len) {
          const hi = hexVal(bytes[i]);
          const lo = hexVal(bytes[i + 1]);
          if (hi >= 0 && lo >= 0) {
            i += 2;
            if (skipNextChars > 0) {
              skipNextChars--;
            } else if (!currentState().skip) {
              hexBuf.push((hi << 4) | lo);
            }
            continue;
          }
        }
        // 畸形 \' 兜底跳过
        continue;
      }

      // 非 \'hh 控制字前先刷出已累积的十六进制字节
      flushHex();

      // 可忽略目的地标记 \*
      if (next === 0x2a /* * */) {
        ignorableGroupPending = true;
        i++;
        continue;
      }

      // 符号转义
      if (!isAsciiLetter(next)) {
        i++;
        if (currentState().skip) continue;
        if (skipNextChars > 0) {
          skipNextChars--;
          continue;
        }
        switch (next) {
          case 0x5c: // \\
            out.push('\\');
            break;
          case 0x7b: // \{
            out.push('{');
            break;
          case 0x7d: // \}
            out.push('}');
            break;
          case 0x7e: // \~ 不换行空格
            out.push('\u00a0');
            break;
          case 0x2d: // \- 软连字符（忽略）
            break;
          case 0x5f: // \_ 不换行连字符
            out.push('-');
            break;
          case 0x0a: // \<LF>
          case 0x0d: // \<CR>
            out.push('\n');
            break;
          default:
            break;
        }
        continue;
      }

      // 读取控制字名称
      const wordStart = i;
      while (i < len && isAsciiLetter(bytes[i])) i++;
      let word = '';
      for (let k = wordStart; k < i; k++) {
        word += String.fromCharCode(bytes[k]);
      }
      const lowerWord = word.toLowerCase();

      // 可选数值参数（可带负号）
      let hasParam = false;
      let param = 0;
      let sign = 1;
      if (i < len && (bytes[i] === 0x2d /* - */ || isAsciiDigit(bytes[i]))) {
        if (bytes[i] === 0x2d) {
          sign = -1;
          i++;
        }
        const numStart = i;
        while (i < len && isAsciiDigit(bytes[i])) {
          param = param * 10 + (bytes[i] - 0x30);
          i++;
        }
        if (i > numStart) {
          hasParam = true;
          param *= sign;
        }
      }

      // 控制字后紧跟的单个空格是分隔符，需要消费
      if (i < len && bytes[i] === 0x20) {
        i++;
      }

      // 若此前出现 \*，则未知目的地整组跳过
      if (ignorableGroupPending) {
        ignorableGroupPending = false;
        currentState().skip = true;
        continue;
      }

      if (SKIP_DESTINATIONS.has(lowerWord)) {
        currentState().skip = true;
        continue;
      }

      // 代码页声明（即使在顶层也需生效）
      if (lowerWord === 'ansicpg' && hasParam) {
        const mapped = CODEPAGE_MAP[param];
        if (mapped) codePage = mapped;
        continue;
      }

      if (lowerWord === 'uc' && hasParam && param >= 0) {
        currentState().uc = param;
        continue;
      }

      if (currentState().skip) continue;

      if (lowerWord === 'u' && hasParam) {
        const codeUnit = param < 0 ? param + 65536 : param;
        if (codeUnit >= 0 && codeUnit <= 0xffff) {
          out.push(String.fromCharCode(codeUnit));
        }
        skipNextChars = currentState().uc;
        continue;
      }

      switch (lowerWord) {
        case 'par':
        case 'line':
          out.push('\n');
          break;
        case 'tab':
          out.push('\t');
          break;
        case 'emdash':
          out.push('\u2014');
          break;
        case 'endash':
          out.push('\u2013');
          break;
        case 'lquote':
          out.push('\u2018');
          break;
        case 'rquote':
          out.push('\u2019');
          break;
        case 'ldblquote':
          out.push('\u201c');
          break;
        case 'rdblquote':
          out.push('\u201d');
          break;
        case 'bullet':
          out.push('\u2022');
          break;
        default:
          break;
      }
      continue;
    }

    // 普通字节字符
    flushHex();
    if (skipNextChars > 0) {
      skipNextChars--;
    } else if (!currentState().skip) {
      out.push(String.fromCharCode(ch));
    }
    i++;
  }

  flushHex();
  return out.join('');
}

export async function parseRtf(file: File, preloadedBuffer?: ArrayBuffer): Promise<ParsedBook> {
  const buffer = preloadedBuffer ?? (await file.arrayBuffer());
  const bookId = (await sha256Hex(buffer)).slice(0, 32);
  const text = extractRtfText(new Uint8Array(buffer));

  return buildBookFromText({
    bookId,
    title: stripBookExtension(file.name) || '未命名文档',
    format: 'rtf',
    text,
  });
}
