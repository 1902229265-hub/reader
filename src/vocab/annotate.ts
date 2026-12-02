import { lemmatize } from './lemma';
import { TAG_BITS, type WordlistData } from './wordlist';

export type VocabLevel = 'zk' | 'gk' | 'cet4' | 'cet6' | 'ky' | 'ielts_toefl' | 'custom';

export interface UnknownWord {
  surface: string;
  lemma: string;
  start: number;
  end: number;
}

const LEVEL_CONFIG: Record<Exclude<VocabLevel, 'custom'>, { mask: number; rankLimit: number }> = {
  zk: {
    mask: TAG_BITS.zk,
    rankLimit: 1500,
  },
  gk: {
    mask: TAG_BITS.zk | TAG_BITS.gk,
    rankLimit: 3500,
  },
  cet4: {
    mask: TAG_BITS.zk | TAG_BITS.gk | TAG_BITS.cet4,
    rankLimit: 4500,
  },
  cet6: {
    mask: TAG_BITS.zk | TAG_BITS.gk | TAG_BITS.cet4 | TAG_BITS.cet6,
    rankLimit: 6000,
  },
  ky: {
    mask: TAG_BITS.zk | TAG_BITS.gk | TAG_BITS.cet4 | TAG_BITS.cet6 | TAG_BITS.ky,
    rankLimit: 6500,
  },
  ielts_toefl: {
    mask:
      TAG_BITS.zk |
      TAG_BITS.gk |
      TAG_BITS.cet4 |
      TAG_BITS.cet6 |
      TAG_BITS.ky |
      TAG_BITS.toefl |
      TAG_BITS.ielts,
    rankLimit: 10000,
  },
};

const COMMON_CONTRACTIONS = new Set([
  "don't",
  "doesn't",
  "didn't",
  "can't",
  "won't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "haven't",
  "hasn't",
  "hadn't",
  "wouldn't",
  "couldn't",
  "shouldn't",
  "mustn't",
  "needn't",
  "shan't",
  "ain't",
  "it's",
  "that's",
  "there's",
  "here's",
  "what's",
  "who's",
  "where's",
  "when's",
  "how's",
  "he's",
  "she's",
  "let's",
  "i'm",
  "i've",
  "i'll",
  "i'd",
  "you're",
  "you've",
  "you'll",
  "you'd",
  "we're",
  "we've",
  "we'll",
  "we'd",
  "they're",
  "they've",
  "they'll",
  "they'd",
  "he'll",
  "he'd",
  "she'll",
  "she'd",
  "it'll",
  "it'd",
  "that'll",
  "that'd",
  "there'll",
  "who'll",
  "who'd",
  "o'clock",
  "y'all",
  "ma'am",
]);

// URL 与邮箱区间匹配
const SKIP_SPAN_RE =
  /(?:https?:\/\/[^\s<>"'()[\]{}]+|www\.[^\s<>"'()[\]{}]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

// Unicode 字母/变音符号/数字/下划线分词，保留内部直引号 '、弯引号 ’ (U+2019)、点号与连字符
const TOKEN_RE = /[\p{L}\p{M}\p{N}_]+(?:['’.-][\p{L}\p{M}\p{N}_]+)*/gu;

/** 代码块（<pre）和表格（<table）段落整体不做筛词 */
export function shouldSkipVocabParagraph(html: string): boolean {
  const lower = html.trimStart().toLowerCase();
  return lower.startsWith('<pre') || lower.startsWith('<table');
}

function collectSkipSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  SKIP_SPAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SKIP_SPAN_RE.exec(text)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function isInsideSkipSpans(start: number, end: number, spans: Array<[number, number]>): boolean {
  for (const [s, e] of spans) {
    if (start < e && end > s) return true;
    if (s >= end) break;
  }
  return false;
}

/**
 * 基于原始字符串判断 start 位置是否处于句首（不做空白归一化）：
 * - 字符串开头（前面只有空白或开引号/括号）
 * - 前面紧跟换行符 \n
 * - 前面（忽略空白与引号/括号）紧跟句末标点 . ! ? 。 ！ ？
 */
function isSentenceStart(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return true;
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '"' ||
      ch === "'" ||
      ch === '“' ||
      ch === '”' ||
      ch === '‘' ||
      ch === '’' ||
      ch === '(' ||
      ch === '[' ||
      ch === '{' ||
      ch === '—' ||
      ch === '–'
    ) {
      i--;
      continue;
    }
    return ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？';
  }
  return true;
}

function isFormKnown(
  form: string,
  level: VocabLevel,
  knownWords: ReadonlySet<string>,
  wordlist: WordlistData,
  customFreqThreshold: number,
): boolean {
  if (knownWords.has(form)) return true;

  const entry = wordlist.words.get(form);
  if (!entry) return false;

  if (level === 'custom') {
    return entry.rank > 0 && entry.rank <= customFreqThreshold;
  }

  const cfg = LEVEL_CONFIG[level];
  if ((entry.tagMask & cfg.mask) !== 0) return true;
  if (entry.rank > 0 && entry.rank <= cfg.rankLimit) return true;
  return false;
}

/**
 * 纯函数：在给定文本中筛出超出指定英语水平的生词。
 * 返回的 start/end 严格相对于传入的 text（满足 text.slice(start, end) === surface）。
 */
export function findUnknownWords(
  text: string,
  level: VocabLevel,
  knownWords: ReadonlySet<string>,
  wordlist: WordlistData,
  customFreqThreshold = 5000,
): UnknownWord[] {
  if (!text) return [];

  const skipSpans = collectSkipSpans(text);
  const results: UnknownWord[] = [];

  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_RE.exec(text)) !== null) {
    const fullToken = match[0];
    const fullStart = match.index;
    const fullEnd = fullStart + fullToken.length;

    if (isInsideSkipSpans(fullStart, fullEnd, skipSpans)) continue;

    // 跳过含下划线或点号的标识符（如 foo_bar、model.fit、numpy.ndarray）
    if (fullToken.includes('_') || fullToken.includes('.')) continue;

    // 连字符词拆开分别判断，保持各子词精确偏移
    let cursor = fullStart;
    const parts = fullToken.split('-');
    for (let pi = 0; pi < parts.length; pi++) {
      let part = parts[pi];
      let segStart = cursor;
      let segEnd = cursor + part.length;
      cursor = segEnd + 1; // +1 跳过 '-'

      if (!part) continue;

      // 剥离首尾的直引号或弯引号
      while (part.length > 0 && (part[0] === "'" || part[0] === '’')) {
        part = part.slice(1);
        segStart++;
      }
      while (part.length > 0 && (part[part.length - 1] === "'" || part[part.length - 1] === '’')) {
        part = part.slice(0, -1);
        segEnd--;
      }
      if (!part) continue;

      // 含非 ASCII 字母（如 café、中文等，排除弯引号 U+2019）整体跳过，不切残词
      if (/[^ -~’]/.test(part)) continue;

      // 含数字跳过
      if (/\d/.test(part)) continue;

      // 处理直引号 ' 和弯引号 ’（U+2019）的缩写与所有格
      if (part.includes("'") || part.includes('’')) {
        const normalized = part.replace(/’/g, "'");
        const normLower = normalized.toLowerCase();
        if (COMMON_CONTRACTIONS.has(normLower)) continue;

        if (normLower.endsWith("'s") && part.length > 2) {
          part = part.slice(0, -2);
          segEnd -= 2;
          // 剥离所有格后若仍含撇号则跳过
          if (part.includes("'") || part.includes('’')) continue;
        } else {
          // 其余非常见含撇号缩写/拼写（如 rock'n'roll）跳过
          continue;
        }
      }

      // 长度少于 3 个字母跳过
      if (part.length < 3) continue;

      // 此时 part 必为纯 ASCII 字母
      if (!/^[A-Za-z]+$/.test(part)) continue;

      // 全大写缩写跳过（如 API、NASA、HTTP）
      if (part === part.toUpperCase()) continue;

      // camelCase / PascalCase（词内有大写字母）作为标识符跳过
      if (/[A-Z]/.test(part.slice(1))) continue;

      // 非句首的大写开头词视为专有名词跳过；句首的大写开头词按小写正常查表
      if (part[0] >= 'A' && part[0] <= 'Z' && !isSentenceStart(text, segStart)) {
        continue;
      }

      const surfaceLower = part.toLowerCase();
      const lemma = lemmatize(surfaceLower, wordlist);

      // 原词形（小写）或还原后的 lemma 任一满足已掌握即跳过
      if (
        isFormKnown(surfaceLower, level, knownWords, wordlist, customFreqThreshold) ||
        (lemma !== surfaceLower &&
          isFormKnown(lemma, level, knownWords, wordlist, customFreqThreshold))
      ) {
        continue;
      }

      results.push({
        surface: part,
        lemma,
        start: segStart,
        end: segEnd,
      });
    }
  }

  return results;
}
