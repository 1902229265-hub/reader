import type { Book, Chapter, ChapterMeta, Paragraph } from '../types';
import { cyrb53, escapeHtml, norm, sha256Hex, stripBookExtension } from './common';
import {
  DEFAULT_PDF_LAYOUT_CONFIG,
  analyzePdfPages,
  type PdfLayoutConfig,
  type PdfPageData,
  type PdfParagraphEntry,
  type PdfTextItem,
} from './pdfLayout';
import { isChapterHeading } from './textToBook';
import type { ParsedBook } from './types';

export const MAX_PDF_PAGES = 1500;
const SCAN_SAMPLE_RATIOS = [0.1, 0.3, 0.5, 0.7, 0.9] as const;
const NO_READABLE_TEXT_ERROR = '未提取到可读正文，可能是扫描件或文字编码不受支持';
const YIELD_INTERVAL_MS = 50;
const PDF_LOAD_TIMEOUT_MS = 30_000;
const COVER_TARGET_WIDTH = 300;
const COVER_JPEG_QUALITY = 0.82;
const FALLBACK_PAGES_PER_CHAPTER = 10;

interface PdfJsTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

interface PdfJsOutlineItemLike {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfJsOutlineItemLike[];
}

interface PdfJsPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: PdfJsTextItemLike[] }>;
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }): { promise: Promise<void> };
  cleanup(): void;
}

interface PdfJsDocLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfJsPageLike>;
  getMetadata(): Promise<{ info?: Record<string, unknown> }>;
  getOutline(): Promise<PdfJsOutlineItemLike[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  destroy(): Promise<void>;
}

interface PdfJsModuleLike {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfJsDocLike> };
}

let pdfJsPromise: Promise<PdfJsModuleLike> | null = null;

async function loadPdfJs(): Promise<PdfJsModuleLike> {
  if (!pdfJsPromise) {
    pdfJsPromise = (async () => {
      try {
        const mod = (await import(
          'pdfjs-dist/legacy/build/pdf.mjs'
        )) as unknown as PdfJsModuleLike;
        // 仅在浏览器 / Vite 环境下配置 Worker 静态 URL（Node 测试环境无 ?url 转换）
        if (typeof window !== 'undefined' && typeof import.meta.env !== 'undefined') {
          const workerMod = (await import(
            'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
          )) as { default: string };
          mod.GlobalWorkerOptions.workerSrc = workerMod.default;
        }
        return mod;
      } catch (err) {
        // 失败时清除缓存，避免永久卡在 rejected Promise
        pdfJsPromise = null;
        console.error('[pdf] 加载 pdfjs 失败：', err);
        throw new Error('PDF 解析引擎加载失败，请刷新页面后重试');
      }
    })();
  }
  return pdfJsPromise;
}

function getBaseUrl(): string {
  const raw =
    typeof import.meta.env !== 'undefined' && typeof import.meta.env.BASE_URL === 'string'
      ? import.meta.env.BASE_URL
      : '/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function sanitizeMetaString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let stripped = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    stripped += code < 0x20 || code === 0x7f ? ' ' : raw[i];
  }
  const cleaned = norm(stripped);
  if (!cleaned) return undefined;
  // 过滤大面积乱码
  const repCount = (cleaned.match(/\uFFFD/g) ?? []).length;
  if (repCount / cleaned.length > 0.2) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned;
}

/** 确定性独立页码标记判定（不误判合法短正文） */
function isStandalonePageMarker(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 24) return false;
  if (/^[-—–·|\s]*\d{1,5}[-—–·|\s]*$/.test(s)) return true;
  if (/^[-—–·|\s]*\d{1,5}\s*[/／]\s*\d{1,5}[-—–·|\s]*$/.test(s)) return true;
  if (/^[-—–·|\s]*[ivxlcdm]{1,7}[-—–·|\s]*$/i.test(s)) return true;
  if (/^(?:page|p\.)\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?$/i.test(s)) return true;
  if (/^第\s*\d{1,5}\s*页(?:\s*[/／]\s*共?\s*\d{1,5}\s*页?)?$/.test(s)) return true;
  return false;
}

/** 判断单页提取项中是否存在除独立页码外的可读正文（不设固定字符数门槛） */
function hasReadableBodyItems(items: readonly PdfJsTextItemLike[]): boolean {
  const tokens: string[] = [];
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const s = it.str.trim();
    if (s) tokens.push(s);
  }
  if (tokens.length === 0) return false;
  const joined = tokens.join(' ').trim();
  if (!joined || isStandalonePageMarker(joined)) return false;
  return tokens.some((t) => !isStandalonePageMarker(t));
}

function getScanSamplePageNumbers(numPages: number): number[] {
  if (numPages <= 5) {
    return Array.from({ length: numPages }, (_, i) => i + 1);
  }
  const set = new Set<number>();
  for (const ratio of SCAN_SAMPLE_RATIOS) {
    const p = Math.min(numPages, Math.max(1, Math.round(numPages * ratio)));
    set.add(p);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function extractItemsFromTextContent(items: readonly PdfJsTextItemLike[]): PdfTextItem[] {
  const out: PdfTextItem[] = [];
  for (const it of items) {
    if (typeof it.str !== 'string' || !it.str) continue;
    const tr = Array.isArray(it.transform) && it.transform.length >= 6 ? it.transform : [12, 0, 0, 12, 0, 0];
    const fontSize = Math.hypot(tr[0], tr[1]) || Math.abs(tr[3]) || it.height || 12;
    out.push({
      str: it.str,
      x: tr[4] ?? 0,
      y: tr[5] ?? 0,
      width: typeof it.width === 'number' && it.width >= 0 ? it.width : 0,
      height: fontSize,
      hasEOL: Boolean(it.hasEOL),
    });
  }
  return out;
}

/** 渲染第 1 页为宽约 300px 的 JPEG 缩略图；任何失败均吞掉并回退占位封面 */
async function renderFirstPageCover(page: PdfJsPageLike): Promise<string | undefined> {
  if (typeof document === 'undefined') return undefined;
  try {
    const baseVp = page.getViewport({ scale: 1 });
    if (baseVp.width <= 0 || baseVp.height <= 0) return undefined;
    const scale = COVER_TARGET_WIDTH / baseVp.width;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    // 填充白底，避免透明页面转 JPEG 后背景发黑
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', COVER_JPEG_QUALITY);
    return dataUrl.startsWith('data:image/jpeg') ? dataUrl : undefined;
  } catch (err) {
    console.warn('[pdf] 首页封面渲染失败，已使用占位封面：', err);
    return undefined;
  }
}

interface OutlineEntry {
  title: string;
  startPage: number; // 1-based
}

async function resolveOutlinePage(
  pdf: PdfJsDocLike,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === 'number') {
      return ref + 1;
    }
    if (ref && typeof ref === 'object') {
      const idx = await pdf.getPageIndex(ref);
      return idx + 1;
    }
    return null;
  } catch {
    return null;
  }
}

async function extractOutlineEntries(pdf: PdfJsDocLike): Promise<OutlineEntry[]> {
  let rawOutline: PdfJsOutlineItemLike[] | null = null;
  try {
    rawOutline = await pdf.getOutline();
  } catch {
    return [];
  }
  if (!rawOutline || rawOutline.length === 0) return [];

  const dedupeAndSort = (list: OutlineEntry[]): OutlineEntry[] => {
    const byPage = new Map<number, string>();
    for (const item of list) {
      if (item.startPage < 1 || item.startPage > pdf.numPages) continue;
      if (!byPage.has(item.startPage)) {
        byPage.set(item.startPage, item.title);
      }
    }
    return Array.from(byPage.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([startPage, title]) => ({ startPage, title }));
  };

  const level0: OutlineEntry[] = [];
  const level0And1: OutlineEntry[] = [];

  for (const item of rawOutline) {
    const title = norm(item.title);
    const page = await resolveOutlinePage(pdf, item.dest);
    if (title && page !== null) {
      level0.push({ title, startPage: page });
      level0And1.push({ title, startPage: page });
    }
    if (Array.isArray(item.items)) {
      for (const child of item.items) {
        const cTitle = norm(child.title);
        const cPage = await resolveOutlinePage(pdf, child.dest);
        if (cTitle && cPage !== null) {
          level0And1.push({ title: cTitle, startPage: cPage });
        }
      }
    }
  }

  const clean0 = dedupeAndSort(level0);
  if (clean0.length >= 2 && clean0.length <= 200) return clean0;

  const clean01 = dedupeAndSort(level0And1);
  if (clean0.length <= 1 && clean01.length >= 2 && clean01.length <= 200) return clean01;
  if (clean0.length > 200) return clean0;

  return [];
}

interface RawPdfChapter {
  title: string;
  paragraphs: string[];
}

function buildChaptersFromEntries(
  entries: readonly PdfParagraphEntry[],
  outline: readonly OutlineEntry[],
  numPages: number,
  bookTitle: string,
): RawPdfChapter[] {
  if (entries.length === 0) return [];

  // 1. 优先使用 PDF 书签目录
  if (outline.length >= 2) {
    const chapters: RawPdfChapter[] = [];
    const firstStart = outline[0].startPage;
    const preParas = entries.filter((e) => e.pageNumber < firstStart).map((e) => e.text);
    if (preParas.length > 0) {
      chapters.push({ title: bookTitle || '前言', paragraphs: preParas });
    }

    for (let i = 0; i < outline.length; i++) {
      const start = outline[i].startPage;
      const end = i + 1 < outline.length ? outline[i + 1].startPage : numPages + 1;
      const paras = entries
        .filter((e) => e.pageNumber >= start && e.pageNumber < end)
        .map((e) => e.text);
      if (paras.length > 0) {
        chapters.push({ title: outline[i].title, paragraphs: paras });
      }
    }

    if (chapters.length > 0) return chapters;
  }

  // 2. 其次用公共模块的章节标题识别
  const byHeading: RawPdfChapter[] = [];
  let current: RawPdfChapter = { title: '', paragraphs: [] };
  let headingCount = 0;

  for (const entry of entries) {
    if (isChapterHeading(entry.text)) {
      headingCount++;
      if (current.paragraphs.length > 0) {
        byHeading.push(current);
      }
      current = { title: entry.text, paragraphs: [] };
    } else {
      current.paragraphs.push(entry.text);
    }
  }
  if (current.paragraphs.length > 0) {
    byHeading.push(current);
  }

  if (headingCount >= 2 && byHeading.length >= 2) {
    return byHeading.map((c, idx) => ({
      title: c.title || `第 ${idx + 1} 章`,
      paragraphs: c.paragraphs,
    }));
  }

  // 3. 兜底：按每 10 页一章，标题「第 N–M 页」
  const buckets = new Map<number, string[]>();
  for (const entry of entries) {
    const bucketIdx = Math.floor((entry.pageNumber - 1) / FALLBACK_PAGES_PER_CHAPTER);
    const list = buckets.get(bucketIdx);
    if (list) list.push(entry.text);
    else buckets.set(bucketIdx, [entry.text]);
  }

  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([bucketIdx, paragraphs]) => {
      const startPage = bucketIdx * FALLBACK_PAGES_PER_CHAPTER + 1;
      const endPage = Math.min(numPages, startPage + FALLBACK_PAGES_PER_CHAPTER - 1);
      const title = startPage === endPage ? `第 ${startPage} 页` : `第 ${startPage}–${endPage} 页`;
      return { title, paragraphs };
    });
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export interface ParsePdfOptions {
  onProgress?: (message: string) => void;
  layoutConfig?: Partial<PdfLayoutConfig>;
}

export async function parsePdf(
  file: File,
  preloadedBuffer?: ArrayBuffer,
  options?: ParsePdfOptions,
): Promise<ParsedBook> {
  const buffer = preloadedBuffer ?? (await file.arrayBuffer());
  // 先计算 bookId，再将 buffer 交给 pdf.js Worker，避免额外拷贝一份 150MB 内存
  const bookId = (await sha256Hex(buffer)).slice(0, 32);

  const pdfjs = await loadPdfJs();
  const base = getBaseUrl();

  let pdf: PdfJsDocLike;
  let loadTimeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: false,
      cMapUrl: `${base}pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${base}pdfjs/standard_fonts/`,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      loadTimeoutId = setTimeout(() => {
        const timeoutErr = new Error('PDF_LOAD_TIMEOUT');
        timeoutErr.name = 'PdfLoadTimeout';
        reject(timeoutErr);
      }, PDF_LOAD_TIMEOUT_MS);
    });
    pdf = await Promise.race([loadingTask.promise, timeoutPromise]);
  } catch (err) {
    console.error('[pdf] getDocument 失败：', err);
    const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
    if (name === 'PasswordException') {
      throw new Error('该 PDF 有密码，暂不支持');
    }
    if (name === 'PdfLoadTimeout') {
      throw new Error('PDF 解析超时，请检查文件或刷新页面后重试');
    }
    throw new Error('PDF 文件损坏或无法解析');
  } finally {
    if (loadTimeoutId !== undefined) clearTimeout(loadTimeoutId);
  }

  try {
    const numPages = pdf.numPages;
    if (numPages <= 0) {
      throw new Error('PDF 文件损坏或无法解析');
    }
    if (numPages > MAX_PDF_PAGES) {
      throw new Error(`PDF 页数过多（${numPages} 页，最大支持 ${MAX_PDF_PAGES} 页）`);
    }

    // 1. 抽样初筛（仅用于快速确认存在可读正文；抽样未命中时不提前拒绝，继续全量检查）
    const samplePages = getScanSamplePageNumbers(numPages);
    let sampleFoundReadable = false;
    for (const pNum of samplePages) {
      const page = await pdf.getPage(pNum);
      try {
        const tc = await page.getTextContent();
        if (hasReadableBodyItems(tc.items)) {
          sampleFoundReadable = true;
          break;
        }
      } finally {
        page.cleanup();
      }
    }
    void sampleFoundReadable;

    // 2. 元数据与书签目录
    let metaTitle: string | undefined;
    let metaAuthor: string | undefined;
    try {
      const meta = await pdf.getMetadata();
      metaTitle = sanitizeMetaString(meta.info?.Title, 120);
      metaAuthor = sanitizeMetaString(meta.info?.Author, 80);
    } catch {
      // 忽略损坏的元数据字典
    }
    const title = metaTitle || stripBookExtension(file.name) || '未命名 PDF';
    const outline = await extractOutlineEntries(pdf);

    // 3. 逐页提取文字项 + 第 1 页封面渲染，按 ~50ms 耗时让出主线程并立即 page.cleanup()
    const pagesData: PdfPageData[] = [];
    let cover: string | undefined;
    let lastYield = performance.now();

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      if (pageNum === 1 || pageNum === numPages || performance.now() - lastYield >= YIELD_INTERVAL_MS) {
        options?.onProgress?.(`正在解析 PDF ${pageNum}/${numPages} 页`);
        if (pageNum > 1) {
          await yieldToMainThread();
          lastYield = performance.now();
        }
      }

      const page = await pdf.getPage(pageNum);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        pagesData.push({
          pageNumber: pageNum,
          width: viewport.width,
          height: viewport.height,
          items: extractItemsFromTextContent(tc.items),
        });

        if (pageNum === 1) {
          cover = await renderFirstPageCover(page);
        }
      } finally {
        page.cleanup();
      }
    }

    // 4. 第二层纯函数版面分析与全量可读正文校验
    const layout = analyzePdfPages(pagesData, {
      ...DEFAULT_PDF_LAYOUT_CONFIG,
      ...options?.layoutConfig,
    });

    const readableEntries = layout.entries.filter((e) => !isStandalonePageMarker(e.text));
    if (readableEntries.length === 0) {
      throw new Error(NO_READABLE_TEXT_ERROR);
    }

    // 5. 构建章节与统一 ParsedBook
    const rawChapters = buildChaptersFromEntries(readableEntries, outline, numPages, title);
    const chapters: Chapter[] = rawChapters.map((rc, idx) => {
      const chapterId = `${bookId}:c${idx}`;
      const paragraphs: Paragraph[] = rc.paragraphs.map((text, pi) => ({
        id: `${chapterId}:${pi}`,
        html: `<p>${escapeHtml(text)}</p>`,
        text,
        hash: cyrb53(text),
      }));
      return {
        id: chapterId,
        bookId,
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
      id: bookId,
      title,
      ...(metaAuthor ? { author: metaAuthor } : {}),
      ...(cover ? { cover } : {}),
      format: 'pdf',
      chapters: metas,
      addedAt: Date.now(),
    };

    return {
      book,
      chapters,
      ...(layout.suspectedTwoColumn
        ? { importNote: '检测到可能是双栏排版，文字顺序可能错乱' }
        : {}),
    };
  } finally {
    await pdf.destroy().catch(() => {
      // 忽略清理异常
    });
  }
}
