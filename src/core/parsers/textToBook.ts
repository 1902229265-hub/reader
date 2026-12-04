import type { Book, BookFormat, Chapter, ChapterMeta, Paragraph } from '../types';
import { cyrb53, escapeHtml, norm } from './common';
import type { ParsedBook } from './types';

const MAX_HEADING_LENGTH = 60;
const MAX_PARAGRAPH_LENGTH = 2000;
const FALLBACK_CHAPTER_CHARS = 30_000;

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
const TERMINAL_PUNCT_RE = /[。！？.!?…"”’」』）)\]：:]$/;

const CHAPTER_HEADING_PATTERNS: readonly RegExp[] = [
  /^第[零〇一二三四五六七八九十百千万两0-9]+[章节回卷集部篇](?:[\s:：·—\-、.，,].*)?$/,
  /^(?:Chapter|CHAPTER)\s+(?:\d+|[IVXLCDM]+)(?:[\s:：·—\-.,].*)?$/,
  /^(?:Part|PART)\s+(?:\d+|[IVXLCDM]+)(?:[\s:：·—\-.,].*)?$/,
  /^(?:序章|楔子|前言|引子|后记|尾声|终章|番外|引言|导言|绪论|序言|自序|Prologue|PROLOGUE|Epilogue|EPILOGUE)(?:[\s:：·—-].*)?$/,
];

/** 去掉行首全角空格与首尾空白 */
function cleanLine(line: string): string {
  return line.replace(/^[\u3000\s]+/, '').trimEnd();
}

export function isChapterHeading(line: string): boolean {
  const s = cleanLine(line);
  if (!s || s.length > MAX_HEADING_LENGTH) return false;
  return CHAPTER_HEADING_PATTERNS.some((re) => re.test(s));
}

/**
 * 判断文本是否采用"硬换行"（例如英文按固定列宽折行、段落之间用空行分隔）
 * 而非"一行一段"（中文 TXT 常见）。
 */
export function detectHardWrapped(lines: readonly string[]): boolean {
  let multiLineBlocks = 0;
  let internalLines = 0;
  let wrappedLookingLines = 0;

  let block: string[] = [];
  const flush = () => {
    if (block.length >= 2) {
      multiLineBlocks++;
      for (let i = 0; i < block.length - 1; i++) {
        const line = block[i];
        internalLines++;
        if (line.length >= 35 && line.length <= 110 && !TERMINAL_PUNCT_RE.test(line)) {
          wrappedLookingLines++;
        }
      }
    }
    block = [];
  };

  for (const raw of lines) {
    const s = cleanLine(raw);
    if (!s) {
      flush();
    } else {
      block.push(s);
    }
  }
  flush();

  if (multiLineBlocks < 2 || internalLines < 3) return false;
  return wrappedLookingLines / internalLines >= 0.5;
}

/** 合并硬换行块内的相邻行；英文行尾连字符接小写字母时去连字符 */
export function joinWrappedLines(lines: readonly string[]): string {
  let acc = '';
  for (const raw of lines) {
    const line = cleanLine(raw);
    if (!line) continue;
    if (!acc) {
      acc = line;
      continue;
    }
    if (/[A-Za-z]-$/.test(acc) && /^[a-z]/.test(line)) {
      acc = acc.slice(0, -1) + line;
    } else {
      const prevChar = acc[acc.length - 1] ?? '';
      const nextChar = line[0] ?? '';
      if (CJK_CHAR_RE.test(prevChar) || CJK_CHAR_RE.test(nextChar)) {
        acc += line;
      } else {
        acc += ` ${line}`;
      }
    }
  }
  return acc;
}

/** 超过约 2000 字的长段落在句子边界处切分，适配翻译引擎单段长度限制 */
export function splitLongParagraph(text: string, maxLen = MAX_PARAGRAPH_LENGTH): string[] {
  const cleaned = norm(text);
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const result: string[] = [];
  let remaining = cleaned;

  while (remaining.length > maxLen) {
    const windowStr = remaining.slice(0, maxLen);
    const minBreak = Math.floor(maxLen * 0.4);
    let cutAt = -1;

    // 优先在句末标点（含紧随的右引号/括号）处断句
    const sentenceRe = /[。！？；.!?;]["”’」』)\]]*(?=\s|$|[^0-9])/g;
    let m: RegExpExecArray | null;
    while ((m = sentenceRe.exec(windowStr)) !== null) {
      const end = m.index + m[0].length;
      if (end >= minBreak) {
        cutAt = end;
      }
    }

    // 其次在空白处断开（英文长句）
    if (cutAt === -1) {
      const lastSpace = windowStr.lastIndexOf(' ');
      if (lastSpace >= minBreak) {
        cutAt = lastSpace;
      }
    }

    // 兜底硬切
    if (cutAt === -1) {
      cutAt = maxLen;
    }

    const head = remaining.slice(0, cutAt).trim();
    if (head) result.push(head);
    remaining = remaining.slice(cutAt).trim();
  }

  if (remaining) result.push(remaining);
  return result;
}

interface RawChapter {
  title: string;
  paragraphs: string[];
}

function splitTextIntoChapters(rawText: string): RawChapter[] {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const hardWrapped = detectHardWrapped(lines);

  const rawChapters: RawChapter[] = [];
  let current: RawChapter = { title: '', paragraphs: [] };

  const pushParagraph = (text: string) => {
    const pieces = splitLongParagraph(text);
    for (const p of pieces) {
      current.paragraphs.push(p);
    }
  };

  const startNewChapter = (heading: string) => {
    if (current.paragraphs.length > 0 || current.title) {
      rawChapters.push(current);
    }
    current = { title: heading, paragraphs: [] };
  };

  if (hardWrapped) {
    let block: string[] = [];
    const flushBlock = () => {
      if (block.length === 0) return;
      if (block.length === 1 && isChapterHeading(block[0])) {
        startNewChapter(cleanLine(block[0]));
      } else {
        pushParagraph(joinWrappedLines(block));
      }
      block = [];
    };

    for (const line of lines) {
      if (!cleanLine(line)) {
        flushBlock();
      } else {
        block.push(line);
      }
    }
    flushBlock();
  } else {
    let seenNonEmpty = false;
    for (let i = 0; i < lines.length; i++) {
      const s = cleanLine(lines[i]);
      if (!s) continue;

      const prevBlankOrStart = !seenNonEmpty || !cleanLine(lines[i - 1] ?? '');
      const nextBlankOrEnd = i === lines.length - 1 || !cleanLine(lines[i + 1] ?? '');
      seenNonEmpty = true;

      if (isChapterHeading(s) && (prevBlankOrStart || nextBlankOrEnd)) {
        startNewChapter(s);
      } else {
        pushParagraph(s);
      }
    }
  }

  if (current.paragraphs.length > 0) {
    rawChapters.push(current);
  }

  // 过滤空章
  const nonEmpty = rawChapters.filter((c) => c.paragraphs.length > 0);
  if (nonEmpty.length === 0) return [];

  // 识别到的章节数 ≤ 1 时，按每约 30000 字在段落边界自动切分，标题为"第 N 部分"
  if (nonEmpty.length <= 1) {
    const allParas = nonEmpty.flatMap((c) => c.paragraphs);
    const chunked: RawChapter[] = [];
    let buf: string[] = [];
    let charCount = 0;

    for (const p of allParas) {
      if (buf.length > 0 && charCount + p.length > FALLBACK_CHAPTER_CHARS) {
        chunked.push({ title: `第 ${chunked.length + 1} 部分`, paragraphs: buf });
        buf = [];
        charCount = 0;
      }
      buf.push(p);
      charCount += p.length;
    }
    if (buf.length > 0) {
      chunked.push({ title: `第 ${chunked.length + 1} 部分`, paragraphs: buf });
    }
    return chunked;
  }

  return nonEmpty.map((c, idx) => ({
    title: c.title || `第 ${idx + 1} 部分`,
    paragraphs: c.paragraphs,
  }));
}

export interface BuildBookFromTextOptions {
  bookId: string;
  title: string;
  author?: string;
  cover?: string;
  format: BookFormat;
  text: string;
  importNote?: string;
}

/** 将纯文本切分为统一 ParsedBook 结构（供 TXT / RTF / PDF 复用） */
export function buildBookFromText(opts: BuildBookFromTextOptions): ParsedBook {
  const rawChapters = splitTextIntoChapters(opts.text);
  if (rawChapters.length === 0) {
    throw new Error('文件中没有解析到任何正文内容');
  }

  const chapters: Chapter[] = rawChapters.map((rc, idx) => {
    const chapterId = `${opts.bookId}:c${idx}`;
    const paragraphs: Paragraph[] = rc.paragraphs.map((text, pi) => ({
      id: `${chapterId}:${pi}`,
      html: `<p>${escapeHtml(text)}</p>`,
      text,
      hash: cyrb53(text),
    }));
    return {
      id: chapterId,
      bookId: opts.bookId,
      index: idx,
      title: rc.title,
      paragraphs,
    };
  });

  const metas: ChapterMeta[] = chapters.map((c) => ({
    id: c.id,
    index: c.index,
    title: c.title,
  }));

  const book: Book = {
    id: opts.bookId,
    title: opts.title || '未命名书籍',
    ...(opts.author ? { author: opts.author } : {}),
    ...(opts.cover ? { cover: opts.cover } : {}),
    format: opts.format,
    chapters: metas,
    addedAt: Date.now(),
  };

  return {
    book,
    chapters,
    ...(opts.importNote ? { importNote: opts.importNote } : {}),
  };
}
