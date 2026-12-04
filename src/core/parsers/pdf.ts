import type { Book } from '../types';
import { norm, sha256Hex, stripBookExtension } from './common';
import { PdfChapterAssembler } from './pdfChapterAssembler';
import {
  DEFAULT_PDF_IMPORT_BUDGET,
  PdfImportError,
  type ImportProgressCallback,
  type PdfImportBudget,
  type PdfOutlineAnchor,
} from './pdfImportTypes';
import {
  DEFAULT_PDF_LAYOUT_CONFIG,
  extractHeaderFooterTemplates,
  selectHeaderFooterSamplePages,
  type PdfLayoutConfig,
  type PdfPageData,
  type PdfTextItem,
} from './pdfLayout';
import type { ParsedBook } from './types';

const NO_READABLE_TEXT_ERROR = '没有找到可读的文字，可能是扫描版 PDF';
const YIELD_INTERVAL_MS = 50;
const PDF_LOAD_TIMEOUT_MS = 30_000;
const COVER_TARGET_WIDTH = 300;
const COVER_JPEG_QUALITY = 0.82;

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
  streamTextContent?: () => ReadableStream<{ items: PdfJsTextItemLike[] }>;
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

interface PdfJsLoadingTaskLike {
  promise: Promise<PdfJsDocLike>;
  destroy?: () => Promise<void>;
}

interface PdfJsModuleLike {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(params: Record<string, unknown>): PdfJsLoadingTaskLike;
}

export interface PdfExtractPageOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxItemsPerPage?: number;
  maxCharsPerPage?: number;
  renderCover?: boolean;
}

export interface PdfExtractedPage {
  pageData: PdfPageData;
  cover?: string;
}

/** 抽象 PDF 页流数据源（真实 PDF.js 驱动与测试合成页流共用此契约） */
export interface PdfPageSource {
  readonly numPages: number;
  readonly title: string;
  readonly author?: string;
  readonly outline: readonly PdfOutlineAnchor[];
  extractPage(pageNumber: number, options?: PdfExtractPageOptions): Promise<PdfExtractedPage>;
  destroy(): Promise<void>;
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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }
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
  const repCount = (cleaned.match(/\uFFFD/g) ?? []).length;
  if (repCount / cleaned.length > 0.2) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned;
}

function convertTextItem(it: PdfJsTextItemLike): PdfTextItem | null {
  if (typeof it.str !== 'string' || !it.str) return null;
  const tr =
    Array.isArray(it.transform) && it.transform.length >= 6
      ? it.transform
      : [12, 0, 0, 12, 0, 0];
  const fontSize = Math.hypot(tr[0], tr[1]) || Math.abs(tr[3]) || it.height || 12;
  return {
    str: it.str,
    x: tr[4] ?? 0,
    y: tr[5] ?? 0,
    width: typeof it.width === 'number' && it.width >= 0 ? it.width : 0,
    height: fontSize,
    hasEOL: Boolean(it.hasEOL),
  };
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

async function resolveOutlinePage(
  pdf: PdfJsDocLike,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === 'number') return ref + 1;
    if (ref && typeof ref === 'object') {
      const idx = await pdf.getPageIndex(ref);
      return idx + 1;
    }
    return null;
  } catch {
    return null;
  }
}

async function extractOutlineEntries(
  pdf: PdfJsDocLike,
  signal?: AbortSignal,
): Promise<PdfOutlineAnchor[]> {
  let rawOutline: PdfJsOutlineItemLike[] | null = null;
  try {
    rawOutline = await pdf.getOutline();
  } catch {
    return [];
  }
  if (!rawOutline || rawOutline.length === 0) return [];

  const dedupeAndSort = (list: PdfOutlineAnchor[]): PdfOutlineAnchor[] => {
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

  const level0: PdfOutlineAnchor[] = [];
  const level0And1: PdfOutlineAnchor[] = [];

  for (const item of rawOutline) {
    throwIfAborted(signal);
    const title = norm(item.title);
    const page = await resolveOutlinePage(pdf, item.dest);
    if (title && page !== null) {
      level0.push({ title, startPage: page });
      level0And1.push({ title, startPage: page });
    }
    if (Array.isArray(item.items)) {
      for (const child of item.items) {
        throwIfAborted(signal);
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

/** 用 streamTextContent() 分块提取单页文字，实时检查单页预算、超时与取消信号 */
async function readPageTextItemsStreaming(
  page: PdfJsPageLike,
  pageNumber: number,
  options: {
    signal?: AbortSignal;
    timeoutMs: number;
    maxItemsPerPage: number;
    maxCharsPerPage: number;
  },
): Promise<PdfTextItem[]> {
  const { signal, timeoutMs, maxItemsPerPage, maxCharsPerPage } = options;
  const deadline = performance.now() + timeoutMs;
  const out: PdfTextItem[] = [];
  let charCount = 0;

  const checkGuards = () => {
    throwIfAborted(signal);
    if (performance.now() > deadline) {
      console.error('[pdf] 单页提取超时：', { pageNumber, timeoutMs });
      throw new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止', {
        pageNumber,
        timeoutMs,
      });
    }
  };

  const pushItems = (rawItems: readonly PdfJsTextItemLike[]) => {
    for (const raw of rawItems) {
      const converted = convertTextItem(raw);
      if (!converted) continue;
      out.push(converted);
      charCount += converted.str.length;
      if (out.length > maxItemsPerPage) {
        console.error('[pdf] 单页文本项超限：', {
          pageNumber,
          itemCount: out.length,
          limit: maxItemsPerPage,
        });
        throw new PdfImportError('PAGE_TOO_COMPLEX', '这个 PDF 里有页面过于复杂，无法导入', {
          pageNumber,
          itemCount: out.length,
          limit: maxItemsPerPage,
        });
      }
      if (charCount > maxCharsPerPage) {
        console.error('[pdf] 单页字符数超限：', {
          pageNumber,
          charCount,
          limit: maxCharsPerPage,
        });
        throw new PdfImportError('PAGE_TOO_COMPLEX', '这个 PDF 里有页面过于复杂，无法导入', {
          pageNumber,
          charCount,
          limit: maxCharsPerPage,
        });
      }
    }
  };

  if (typeof page.streamTextContent === 'function') {
    const stream = page.streamTextContent();
    const reader = stream.getReader();
    try {
      while (true) {
        checkGuards();
        const remaining = Math.max(1, deadline - performance.now());
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const readRes = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timerId = setTimeout(() => {
              console.error('[pdf] 流式单页提取超时：', { pageNumber, timeoutMs });
              reject(
                new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止', {
                  pageNumber,
                  timeoutMs,
                }),
              );
            }, remaining);
          }),
        ]).finally(() => {
          if (timerId !== undefined) clearTimeout(timerId);
        });

        if (readRes.done) break;
        if (readRes.value && Array.isArray(readRes.value.items)) {
          pushItems(readRes.value.items);
        }
      }
    } finally {
      await reader.cancel().catch(() => {
        // 忽略取消流异常
      });
    }
    return out;
  }

  // 兜底：若运行环境或模拟对象无 streamTextContent，则退回 getTextContent
  checkGuards();
  const remaining = Math.max(1, deadline - performance.now());
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const tc = await Promise.race([
    page.getTextContent(),
    new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        console.error('[pdf] 单页提取超时：', { pageNumber, timeoutMs });
        reject(
          new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止', {
            pageNumber,
            timeoutMs,
          }),
        );
      }, remaining);
    }),
  ]).finally(() => {
    if (timerId !== undefined) clearTimeout(timerId);
  });
  pushItems(tc.items);
  return out;
}

/**
 * 打开 PDF.js 文档并返回可增量提取页流的 PdfPageSource。
 * 调用方必须在 finally 中调用 source.destroy() 释放文档与加载任务。
 */
export async function openPdfJsSource(
  buffer: ArrayBuffer,
  fileName: string,
  options?: { signal?: AbortSignal; loadTimeoutMs?: number },
): Promise<PdfPageSource> {
  const signal = options?.signal;
  throwIfAborted(signal);

  const pdfjs = await loadPdfJs();
  throwIfAborted(signal);

  const base = getBaseUrl();
  const timeoutMs = options?.loadTimeoutMs ?? PDF_LOAD_TIMEOUT_MS;
  let loadingTask: PdfJsLoadingTaskLike | null = null;
  let pdf: PdfJsDocLike | null = null;
  let loadTimeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: false,
      cMapUrl: `${base}pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${base}pdfjs/standard_fonts/`,
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      loadTimeoutId = setTimeout(() => {
        console.error('[pdf] 文档加载超时：', { timeoutMs });
        reject(new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止'));
      }, timeoutMs);
    });

    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new PdfImportError('CANCELLED', '已取消导入'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(new PdfImportError('CANCELLED', '已取消导入')),
            { once: true },
          );
        })
      : null;

    const racers: Promise<PdfJsDocLike>[] = [loadingTask.promise, timeoutPromise];
    if (abortPromise) racers.push(abortPromise);

    pdf = await Promise.race(racers);
  } catch (err) {
    if (loadingTask?.destroy) {
      await loadingTask.destroy().catch(() => {});
    }
    if (err instanceof PdfImportError) throw err;
    console.error('[pdf] getDocument 失败：', err);
    const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
    if (name === 'PasswordException') {
      throw new Error('该 PDF 有密码，暂不支持');
    }
    throw new Error('PDF 文件损坏或无法解析');
  } finally {
    if (loadTimeoutId !== undefined) clearTimeout(loadTimeoutId);
  }

  const cleanupAll = async () => {
    if (pdf) {
      await pdf.destroy().catch(() => {});
      pdf = null;
    }
    if (loadingTask?.destroy) {
      await loadingTask.destroy().catch(() => {});
      loadingTask = null;
    }
  };

  try {
    const doc = pdf;
    if (!doc || doc.numPages <= 0) {
      throw new Error('PDF 文件损坏或无法解析');
    }

    throwIfAborted(signal);
    let metaTitle: string | undefined;
    let metaAuthor: string | undefined;
    try {
      const meta = await doc.getMetadata();
      metaTitle = sanitizeMetaString(meta.info?.Title, 120);
      metaAuthor = sanitizeMetaString(meta.info?.Author, 80);
    } catch {
      // 忽略损坏的元数据字典
    }
    const title = metaTitle || stripBookExtension(fileName) || '未命名 PDF';
    const outline = await extractOutlineEntries(doc, signal);

    return {
      numPages: doc.numPages,
      title,
      author: metaAuthor,
      outline,
      async extractPage(pageNumber: number, opts?: PdfExtractPageOptions): Promise<PdfExtractedPage> {
        throwIfAborted(opts?.signal);
        const page = await doc.getPage(pageNumber);
        try {
          const viewport = page.getViewport({ scale: 1 });
          const items = await readPageTextItemsStreaming(page, pageNumber, {
            signal: opts?.signal,
            timeoutMs: opts?.timeoutMs ?? DEFAULT_PDF_IMPORT_BUDGET.maxPageTimeoutMs,
            maxItemsPerPage: opts?.maxItemsPerPage ?? DEFAULT_PDF_IMPORT_BUDGET.maxItemsPerPage,
            maxCharsPerPage: opts?.maxCharsPerPage ?? DEFAULT_PDF_IMPORT_BUDGET.maxCharsPerPage,
          });
          let cover: string | undefined;
          if (opts?.renderCover) {
            cover = await renderFirstPageCover(page);
          }
          return {
            pageData: {
              pageNumber,
              width: viewport.width,
              height: viewport.height,
              items,
            },
            cover,
          };
        } finally {
          page.cleanup();
        }
      },
      destroy: cleanupAll,
    };
  } catch (err) {
    await cleanupAll();
    throw err;
  }
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export interface ParsePdfOptions {
  signal?: AbortSignal;
  onProgress?: ImportProgressCallback;
  layoutConfig?: Partial<PdfLayoutConfig>;
  budget?: Partial<PdfImportBudget>;
}

/**
 * 内存有界的单次解析入口（供 parseBookFile 直接调用以及无 Web Locks 环境降级使用）。
 */
export async function parsePdf(
  file: File,
  preloadedBuffer?: ArrayBuffer,
  options?: ParsePdfOptions,
): Promise<ParsedBook> {
  const budget: PdfImportBudget = { ...DEFAULT_PDF_IMPORT_BUDGET, ...options?.budget };
  if (file.size > budget.maxFileBytes) {
    console.error('[pdf] 文件体积超限：', { size: file.size, limit: budget.maxFileBytes });
    throw new PdfImportError('FILE_TOO_LARGE', '这个 PDF 文件太大，暂时无法导入');
  }

  throwIfAborted(options?.signal);
  const buffer = preloadedBuffer ?? (await file.arrayBuffer());
  throwIfAborted(options?.signal);
  const bookId = (await sha256Hex(buffer)).slice(0, 32);

  options?.onProgress?.('正在加载 PDF…', {
    stage: 'loading',
    percent: 1,
    message: '正在加载 PDF…',
  });

  const source = await openPdfJsSource(buffer, file.name, { signal: options?.signal });
  const totalDeadline = performance.now() + budget.maxTotalTimeoutMs;

  try {
    const numPages = source.numPages;

    // 1. 全文分布轻采样构建页眉/页脚模板（最多 24 页，不凭采样提前判无正文）
    options?.onProgress?.('正在分析 PDF 版面…', {
      stage: 'sampling',
      percent: 3,
      totalPages: numPages,
      message: '正在分析 PDF 版面…',
    });

    const sampleNums = selectHeaderFooterSamplePages(numPages, budget.maxSamplePages);
    const sampledPages: PdfPageData[] = [];
    for (const pNum of sampleNums) {
      throwIfAborted(options?.signal);
      const extracted = await source.extractPage(pNum, {
        signal: options?.signal,
        timeoutMs: budget.maxPageTimeoutMs,
        maxItemsPerPage: budget.maxItemsPerPage,
        maxCharsPerPage: budget.maxCharsPerPage,
      });
      sampledPages.push(extracted.pageData);
    }

    const templates = extractHeaderFooterTemplates(sampledPages, numPages, options?.layoutConfig);

    // 2. 逐页增量提取与章节组装
    const assembler = new PdfChapterAssembler({
      bookId,
      bookTitle: source.title,
      totalPages: numPages,
      outline: source.outline,
      templates,
      layoutConfig: { ...DEFAULT_PDF_LAYOUT_CONFIG, ...options?.layoutConfig },
      budget,
    });

    let cover: string | undefined;
    let lastYield = performance.now();

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      throwIfAborted(options?.signal);
      if (performance.now() > totalDeadline) {
        console.error('[pdf] 解析总耗时超限：', { maxTotalTimeoutMs: budget.maxTotalTimeoutMs });
        throw new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止');
      }

      if (pageNum === 1 || pageNum === numPages || performance.now() - lastYield >= YIELD_INTERVAL_MS) {
        const pct = Math.min(90, Math.round(5 + (pageNum / numPages) * 85));
        const msg = `正在解析 PDF ${pageNum}/${numPages} 页`;
        options?.onProgress?.(msg, {
          stage: 'extracting',
          percent: pct,
          currentPage: pageNum,
          totalPages: numPages,
          message: msg,
        });
        if (pageNum > 1) {
          await yieldToMainThread();
          lastYield = performance.now();
        }
      }

      const extracted = await source.extractPage(pageNum, {
        signal: options?.signal,
        timeoutMs: budget.maxPageTimeoutMs,
        maxItemsPerPage: budget.maxItemsPerPage,
        maxCharsPerPage: budget.maxCharsPerPage,
        renderCover: pageNum === 1,
      });

      if (pageNum === 1 && extracted.cover) {
        cover = extracted.cover;
      }

      assembler.pushPage(extracted.pageData);
    }

    throwIfAborted(options?.signal);
    const assembled = assembler.finalize();

    if (assembled.chapters.length === 0) {
      throw new PdfImportError('NO_READABLE_TEXT', NO_READABLE_TEXT_ERROR);
    }

    const book: Book = {
      id: bookId,
      title: source.title,
      ...(source.author ? { author: source.author } : {}),
      ...(cover ? { cover } : {}),
      format: 'pdf',
      chapters: assembled.chapterMetas,
      addedAt: Date.now(),
    };

    return {
      book,
      chapters: assembled.chapters,
      ...(assembled.suspectedTwoColumn
        ? { importNote: '检测到可能是双栏排版，文字顺序可能错乱' }
        : {}),
    };
  } finally {
    await source.destroy();
  }
}
