import { sha256Hex, stripBookExtension } from './common';
import { buildBookFromText } from './textToBook';
import type { ParsedBook } from './types';

/** 供控制台或真机自检的常见编码标签清单 */
export const TEXT_DECODER_TEST_LABELS = [
  'utf-8',
  'utf-16le',
  'utf-16be',
  'gb18030',
  'gbk',
  'big5',
  'windows-1252',
  'windows-1251',
  'shift_jis',
] as const;

export interface EncodingSupportCheck {
  label: string;
  supported: boolean;
  error?: string;
}

/** 在当前运行环境（浏览器 / WebView2 / WKWebView / Node）快速检测各编码标签是否可用 */
export function checkTextDecoderSupport(): EncodingSupportCheck[] {
  return TEXT_DECODER_TEST_LABELS.map((label) => {
    try {
      new TextDecoder(label);
      return { label, supported: true };
    } catch (err) {
      return {
        label,
        supported: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

const LEGACY_CANDIDATES = ['gb18030', 'big5', 'shift_jis', 'windows-1252'] as const;
const SCORE_SAMPLE_BYTES = 64 * 1024;
const MAX_REPLACEMENT_RATIO = 0.05;
const MAX_CONTROL_RATIO = 0.05;

/**
 * 在无 BOM 时，通过奇偶字节位的 NUL 分布检测是否为 UTF-16LE / UTF-16BE：
 * - UTF-16LE 英文/ASCII 文本奇数位大量为 0x00，偶数位几乎无 0x00；
 * - UTF-16BE 相反。
 */
export function detectUtf16WithoutBom(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const sampleLen = Math.min(bytes.length, 4096);
  const pairs = Math.floor(sampleLen / 2);
  if (pairs < 4) return null;

  let evenNulls = 0;
  let oddNulls = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) evenNulls++;
    if (bytes[i + 1] === 0) oddNulls++;
  }

  const evenRatio = evenNulls / pairs;
  const oddRatio = oddNulls / pairs;

  if (oddRatio > 0.3 && evenRatio < 0.02) return 'utf-16le';
  if (evenRatio > 0.3 && oddRatio < 0.02) return 'utf-16be';
  return null;
}

/** 仅在既无 BOM 又不符合 UTF-16 奇偶分布时，检查是否包含大量 NUL 字节（疑似二进制） */
export function looksLikeBinaryWithoutUtf16(bytes: Uint8Array): boolean {
  if (bytes.length >= 2) {
    // 带 UTF-16 BOM
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      return false;
    }
  }
  if (detectUtf16WithoutBom(bytes) !== null) return false;

  const sampleLen = Math.min(bytes.length, 4096);
  if (sampleLen === 0) return false;
  let nullCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) nullCount++;
  }
  return nullCount >= 4 || nullCount / sampleLen > 0.01;
}

interface CandidateScore {
  label: string;
  repRatio: number;
  ctrlRatio: number;
  cjkRatio: number;
  score: number;
}

function scoreDecodedText(label: string, text: string): CandidateScore {
  const len = text.length;
  if (len === 0) {
    return { label, repRatio: 0, ctrlRatio: 0, cjkRatio: 0, score: 0 };
  }

  let repCount = 0;
  let ctrlCount = 0;
  let cjkCount = 0;
  let cjkPunctCount = 0;
  let kanaCount = 0;
  let asciiPrintCount = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) {
      repCount++;
    } else if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      ctrlCount++;
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      cjkCount++;
    } else if ((code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjkPunctCount++;
    } else if (code >= 0x3040 && code <= 0x30ff) {
      kanaCount++;
    } else if ((code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d) {
      asciiPrintCount++;
    }
  }

  const repRatio = repCount / len;
  const ctrlRatio = ctrlCount / len;
  const cjkRatio = cjkCount / len;
  const cjkPunctRatio = cjkPunctCount / len;
  const kanaRatio = kanaCount / len;
  const asciiRatio = asciiPrintCount / len;

  const score =
    cjkRatio * 1.3 +
    cjkPunctRatio * 0.9 +
    kanaRatio * 1.1 +
    asciiRatio * 0.8 -
    repRatio * 10 -
    ctrlRatio * 6;

  return { label, repRatio, ctrlRatio, cjkRatio, score };
}

export interface DecodedTxt {
  text: string;
  encoding: string;
}

/**
 * 编码自动识别与解码：
 * 1. UTF-8 / UTF-16 BOM
 * 2. 无 BOM UTF-16（奇偶位 NUL 分布）
 * 3. UTF-8 严格模式（fatal: true）
 * 4. 候选 gb18030 / big5 / shift_jis / windows-1252：
 *    综合替换字符比例、控制字符比例与常见汉字/可读字符占比评分；
 *    候选差距很小时（替换率差 ≤ 0.5% 且综合分差 ≤ 0.05）优先选 gb18030。
 */
export function decodeTxtBytes(bytes: Uint8Array): DecodedTxt {
  // 1. BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      text: new TextDecoder('utf-8').decode(bytes.subarray(3)),
      encoding: 'UTF-8 (BOM)',
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
      encoding: 'UTF-16LE',
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
      encoding: 'UTF-16BE',
    };
  }

  // 2. 无 BOM UTF-16 探测
  const utf16Guess = detectUtf16WithoutBom(bytes);
  if (utf16Guess) {
    return {
      text: new TextDecoder(utf16Guess).decode(bytes),
      encoding: utf16Guess.toUpperCase(),
    };
  }

  // 3. 拒绝明显的二进制文件（非 UTF-16 且含大量 NUL）
  if (looksLikeBinaryWithoutUtf16(bytes)) {
    throw new Error('暂不支持该格式（文件内容疑似二进制，无法按 TXT 解析）');
  }

  // 4. UTF-8 严格校验
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: utf8, encoding: 'UTF-8' };
  } catch {
    // 继续尝试旧编码候选
  }

  // 5. 在旧编码候选中按替换字符、控制字符与可读/汉字占比评分
  const sample = bytes.length > SCORE_SAMPLE_BYTES ? bytes.subarray(0, SCORE_SAMPLE_BYTES) : bytes;
  const scored: CandidateScore[] = [];

  for (const label of LEGACY_CANDIDATES) {
    try {
      const decoded = new TextDecoder(label, { fatal: false }).decode(sample);
      scored.push(scoreDecodedText(label, decoded));
    } catch {
      // 运行环境不支持某个编码标签时跳过
    }
  }

  if (scored.length === 0) {
    throw new Error('无法识别文件编码，请转换为 UTF-8 后重试');
  }

  const gb = scored.find((s) => s.label === 'gb18030');
  const sorted = [...scored].sort((a, b) => {
    if (Math.abs(a.repRatio - b.repRatio) > 0.005) {
      return a.repRatio - b.repRatio;
    }
    return b.score - a.score;
  });

  let winner = sorted[0];
  // 若候选与 gb18030 差距很小，优先选 gb18030
  if (
    gb &&
    winner.label !== 'gb18030' &&
    gb.repRatio <= MAX_REPLACEMENT_RATIO &&
    gb.ctrlRatio <= MAX_CONTROL_RATIO &&
    Math.abs(gb.repRatio - winner.repRatio) <= 0.005 &&
    winner.score - gb.score <= 0.05
  ) {
    winner = gb;
  }

  if (winner.repRatio > MAX_REPLACEMENT_RATIO || winner.ctrlRatio > MAX_CONTROL_RATIO) {
    throw new Error('无法识别文件编码，请转换为 UTF-8 后重试');
  }

  const fullText = new TextDecoder(winner.label, { fatal: false }).decode(bytes);
  return {
    text: fullText,
    encoding: winner.label.toUpperCase(),
  };
}

export async function parseTxt(file: File, preloadedBuffer?: ArrayBuffer): Promise<ParsedBook> {
  const buffer = preloadedBuffer ?? (await file.arrayBuffer());
  const bookId = (await sha256Hex(buffer)).slice(0, 32);
  const bytes = new Uint8Array(buffer);
  const { text, encoding } = decodeTxtBytes(bytes);

  return buildBookFromText({
    bookId,
    title: stripBookExtension(file.name) || '未命名文本',
    format: 'txt',
    text,
    importNote: `编码：${encoding}`,
  });
}
