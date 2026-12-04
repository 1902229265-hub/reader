import { db } from './db';
import { cyrb53, escapeHtml } from './parsers/common';
import { PdfChapterAssembler } from './parsers/pdfChapterAssembler';
import {
  DEFAULT_PDF_IMPORT_BUDGET,
  PdfImportError,
  type ImportProgressCallback,
  type PdfChapterStrategy,
  type PdfCrossPageCarry,
  type PdfImportBudget,
  type PdfImportManifest,
  type PdfImportProgress,
  type PdfOutlineAnchor,
} from './parsers/pdfImportTypes';
import {
  DEFAULT_PDF_LAYOUT_CONFIG,
  analyzePdfPageIncremental,
  extractHeaderFooterTemplates,
  isStandalonePageNumber,
  selectHeaderFooterSamplePages,
  type PdfLayoutConfig,
  type PdfPageData,
} from './parsers/pdfLayout';
import type { PdfPageSource } from './parsers/pdf';
import { splitLongParagraph } from './parsers/textToBook';
import type { Book, Chapter, ChapterMeta, Paragraph, SettingEntry } from './types';

/* ------------------------------------------------------------------ */
/* 命名空间常量                                                        */
/* ------------------------------------------------------------------ */

export const PDF_IMPORT_MANIFEST_PREFIX = '__pdf_import_manifest__:';
export const PDF_STAGE_PREFIX = '__pdf_stage__:';
export const PDF_RUN_LOCK_PREFIX = 'bilingual-reader:pdf-import:run:';
export const PDF_BOOK_LOCK_PREFIX = 'bilingual-reader:pdf-import:book:';

const YIELD_INTERVAL_MS = 50;
const READY_WRITE_BATCH_CHAPTERS = 20;

/* ------------------------------------------------------------------ */
/* 锁适配器（Web Locks + 可注入测试适配器）                             */
/* ------------------------------------------------------------------ */

export interface PdfLockOptions {
  ifAvailable?: boolean;
  signal?: AbortSignal;
}

export interface PdfLockAdapter {
  readonly supported: boolean;
  request<T>(
    name: string,
    options: PdfLockOptions,
    callback: (granted: boolean) => Promise<T>,
  ): Promise<T>;
}

/** 浏览器 / WebView 默认 Web Locks 适配器；不支持时不回退不可靠时间戳锁 */
export function createWebLockAdapter(): PdfLockAdapter {
  const locks =
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
      ? navigator.locks
      : null;

  if (!locks) {
    return {
      supported: false,
      async request<T>(
        _name: string,
        _options: PdfLockOptions,
        callback: (granted: boolean) => Promise<T>,
      ): Promise<T> {
        return callback(false);
      },
    };
  }

  return {
    supported: true,
    async request<T>(
      name: string,
      options: PdfLockOptions,
      callback: (granted: boolean) => Promise<T>,
    ): Promise<T> {
      const webOpts: LockOptions = {
        mode: 'exclusive',
        ...(options.ifAvailable ? { ifAvailable: true } : {}),
        ...(options.signal && !options.ifAvailable ? { signal: options.signal } : {}),
      };
      return locks.request(name, webOpts, async (lock) => callback(lock !== null));
    },
  };
}

/** 内存模拟锁适配器（供单元测试模拟多标签页并发与活跃占锁） */
export function createInMemoryLockAdapter(): PdfLockAdapter & {
  acquireManual(name: string): () => void;
  isHeld(name: string): boolean;
} {
  const held = new Set<string>();
  const queues = new Map<string, Array<() => void>>();

  const release = (name: string) => {
    const q = queues.get(name);
    if (q && q.length > 0) {
      const next = q.shift()!;
      next();
    } else {
      held.delete(name);
    }
  };

  return {
    supported: true,
    isHeld(name: string): boolean {
      return held.has(name);
    },
    acquireManual(name: string): () => void {
      if (held.has(name)) {
        throw new Error(`Lock already held: ${name}`);
      }
      held.add(name);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release(name);
      };
    },
    async request<T>(
      name: string,
      options: PdfLockOptions,
      callback: (granted: boolean) => Promise<T>,
    ): Promise<T> {
      if (options.ifAvailable) {
        if (held.has(name)) {
          return callback(false);
        }
        held.add(name);
        try {
          return await callback(true);
        } finally {
          release(name);
        }
      }

      if (options.signal?.aborted) {
        throw new PdfImportError('CANCELLED', '已取消 PDF 导入');
      }

      if (held.has(name)) {
        await new Promise<void>((resolve, reject) => {
          const q = queues.get(name) ?? [];
          const onGrant = () => {
            options.signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => {
            const idx = q.indexOf(onGrant);
            if (idx >= 0) q.splice(idx, 1);
            reject(new PdfImportError('CANCELLED', '已取消 PDF 导入'));
          };
          q.push(onGrant);
          queues.set(name, q);
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      } else {
        held.add(name);
      }

      try {
        return await callback(true);
      } finally {
        release(name);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 数据库适配器（Dexie 默认实现 + 测试可注入模拟实现）                   */
/* ------------------------------------------------------------------ */

export interface PdfPublishTx {
  getBook(bookId: string): Promise<Book | undefined>;
  addBook(book: Book): Promise<void>;
  getChaptersSlice(bookId: string, startIndex: number, endIndexExclusive: number): Promise<Chapter[]>;
  bulkAddChapters(chapters: Chapter[]): Promise<void>;
  bulkDeleteChapterIds(ids: string[]): Promise<void>;
  deleteSetting(key: string): Promise<void>;
}

export interface PdfImportDbAdapter {
  getBook(bookId: string): Promise<Book | undefined>;
  putChaptersAndManifest(chapters: Chapter[], manifestKey: string, manifest: PdfImportManifest): Promise<void>;
  getChapterByIndex(bookId: string, index: number): Promise<Chapter | undefined>;
  deleteChaptersByBookId(bookId: string): Promise<void>;
  listManifestSettings(): Promise<Array<{ key: string; value: PdfImportManifest }>>;
  deleteSetting(key: string): Promise<void>;
  runPublishTransaction<T>(fn: (tx: PdfPublishTx) => Promise<T>): Promise<T>;
  runSinglePassPublish(book: Book, chapters: Chapter[]): Promise<{ book: Book; alreadyExisted: boolean }>;
}

export function createDexieImportDbAdapter(): PdfImportDbAdapter {
  return {
    getBook(bookId: string) {
      return db.books.get(bookId);
    },
    async putChaptersAndManifest(chapters, manifestKey, manifest) {
      await db.transaction('rw', db.chapters, db.settings, async () => {
        if (chapters.length > 0) {
          await db.chapters.bulkPut(chapters);
        }
        await db.settings.put({ key: manifestKey, value: manifest });
      });
    },
    getChapterByIndex(bookId, index) {
      return db.chapters.where('[bookId+index]').equals([bookId, index]).first();
    },
    async deleteChaptersByBookId(bookId) {
      await db.chapters.where('bookId').equals(bookId).delete();
    },
    async listManifestSettings() {
      const all = await db.settings
        .where('key')
        .startsWith(PDF_IMPORT_MANIFEST_PREFIX)
        .toArray();
      return all
        .filter((e): e is SettingEntry<PdfImportManifest> => Boolean(e && e.value))
        .map((e) => ({ key: e.key, value: e.value }));
    },
    async deleteSetting(key) {
      await db.settings.delete(key);
    },
    async runPublishTransaction<T>(fn: (tx: PdfPublishTx) => Promise<T>): Promise<T> {
      return db.transaction('rw', db.books, db.chapters, db.settings, async () => {
        const tx: PdfPublishTx = {
          getBook: (id) => db.books.get(id),
          addBook: async (book) => {
            await db.books.add(book);
          },
          getChaptersSlice: (bookId, startIndex, endIndexExclusive) =>
            db.chapters
              .where('[bookId+index]')
              .between([bookId, startIndex], [bookId, endIndexExclusive], true, false)
              .toArray(),
          bulkAddChapters: async (chapters) => {
            if (chapters.length > 0) await db.chapters.bulkAdd(chapters);
          },
          bulkDeleteChapterIds: async (ids) => {
            if (ids.length > 0) await db.chapters.bulkDelete(ids);
          },
          deleteSetting: async (key) => {
            await db.settings.delete(key);
          },
        };
        return fn(tx);
      });
    },
    async runSinglePassPublish(book, chapters) {
      return db.transaction('rw', db.books, db.chapters, async () => {
        const existing = await db.books.get(book.id);
        if (existing) {
          return { book: existing, alreadyExisted: true };
        }
        await db.books.add(book);
        await db.chapters.bulkAdd(chapters);
        return { book, alreadyExisted: false };
      });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 内部辅助                                                            */
/* ------------------------------------------------------------------ */

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String(err.name) : '';
  const message = 'message' in err ? String(err.message) : '';
  return name === 'QuotaExceededError' || /QuotaExceeded/i.test(message);
}

function wrapDbError(err: unknown): never {
  if (err instanceof PdfImportError) throw err;
  if (isQuotaError(err)) {
    console.error('[pdf] 存储空间不足（QuotaExceededError）：', err);
    throw new PdfImportError('STORAGE_QUOTA_EXCEEDED', '存储空间不足，无法导入这个 PDF');
  }
  throw err;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function generateRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isDeterministicPageMarker(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 24) return false;
  if (/^[-—–·|\s]*\d{1,5}\s*[/／]\s*\d{1,5}[-—–·|\s]*$/.test(s)) return true;
  return isStandalonePageNumber(s);
}

interface LightweightParaMeta {
  rawBatchIndex: number;
  offsetInBatch: number;
  startPage: number;
  endPage: number;
  charLen: number;
  isHeading: boolean;
  headingText?: string;
}

interface ChapterPlanSlice {
  title: string;
  startPage: number;
  endPage: number;
  metas: LightweightParaMeta[];
}

function planChaptersFromMeta(
  metas: readonly LightweightParaMeta[],
  outline: readonly PdfOutlineAnchor[],
  totalPages: number,
  bookTitle: string,
  budget: PdfImportBudget,
): { strategy: PdfChapterStrategy; slices: ChapterPlanSlice[] } {
  const partition = (): { strategy: PdfChapterStrategy; rawSlices: ChapterPlanSlice[] } => {
    // 1. 书签优先
    if (outline.length >= 2) {
      const slices: ChapterPlanSlice[] = [];
      const firstStart = outline[0].startPage;
      const pre = metas.filter((m) => m.startPage < firstStart);
      if (pre.length > 0) {
        slices.push({
          title: bookTitle || '前言',
          startPage: pre[0].startPage,
          endPage: pre[pre.length - 1].endPage,
          metas: pre,
        });
      }
      for (let i = 0; i < outline.length; i++) {
        const start = outline[i].startPage;
        const endExclusive = i + 1 < outline.length ? outline[i + 1].startPage : totalPages + 1;
        const matched = metas.filter((m) => m.startPage >= start && m.startPage < endExclusive);
        if (matched.length > 0) {
          slices.push({
            title: outline[i].title,
            startPage: matched[0].startPage,
            endPage: matched[matched.length - 1].endPage,
            metas: matched,
          });
        }
      }
      if (slices.length > 0) return { strategy: 'outline', rawSlices: slices };
    }

    // 2. 至少两个标题
    const byHeading: ChapterPlanSlice[] = [];
    let currentTitle = '';
    let currentMetas: LightweightParaMeta[] = [];
    let headingCount = 0;

    const flush = () => {
      if (currentMetas.length === 0) return;
      byHeading.push({
        title: currentTitle || `第 ${byHeading.length + 1} 章`,
        startPage: currentMetas[0].startPage,
        endPage: currentMetas[currentMetas.length - 1].endPage,
        metas: currentMetas,
      });
      currentMetas = [];
    };

    for (const m of metas) {
      if (m.isHeading) {
        headingCount++;
        flush();
        currentTitle = m.headingText ?? '';
      } else {
        currentMetas.push(m);
      }
    }
    flush();

    if (headingCount >= 2 && byHeading.length >= 2) {
      return { strategy: 'heading', rawSlices: byHeading };
    }

    // 3. 兜底：每 10 页一章
    const step = Math.max(1, budget.defaultSubSplitPages);
    const buckets = new Map<number, LightweightParaMeta[]>();
    for (const m of metas) {
      const idx = Math.floor((m.startPage - 1) / step);
      const list = buckets.get(idx);
      if (list) list.push(m);
      else buckets.set(idx, [m]);
    }
    const fixedSlices: ChapterPlanSlice[] = Array.from(buckets.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([bucketIdx, list]) => {
        const startPage = bucketIdx * step + 1;
        const endPage = Math.min(totalPages, startPage + step - 1);
        const title = startPage === endPage ? `第 ${startPage} 页` : `第 ${startPage}–${endPage} 页`;
        return { title, startPage, endPage, metas: list };
      });
    return { strategy: 'fixed_pages', rawSlices: fixedSlices };
  };

  const { strategy, rawSlices } = partition();
  const bounded: ChapterPlanSlice[] = [];
  const step = Math.max(1, budget.defaultSubSplitPages);

  for (const slice of rawSlices) {
    const pageSpan = slice.endPage - slice.startPage + 1;
    const totalSliceChars = slice.metas.reduce((sum, m) => sum + m.charLen, 0);
    if (pageSpan <= budget.maxPagesPerChapter && totalSliceChars <= budget.maxChapterChars) {
      bounded.push(slice);
      continue;
    }

    let buf: LightweightParaMeta[] = [];
    let bufChars = 0;
    let windowStart = slice.metas[0]?.startPage ?? slice.startPage;
    let partNum = 0;

    const flushSub = () => {
      if (buf.length === 0) return;
      partNum++;
      bounded.push({
        title: `${slice.title}（第 ${partNum} 部分）`,
        startPage: buf[0].startPage,
        endPage: buf[buf.length - 1].endPage,
        metas: buf,
      });
      buf = [];
      bufChars = 0;
    };

    for (const m of slice.metas) {
      if (m.charLen > budget.maxSingleBlockChars) {
        console.error('[pdf] 单块文本超限：', {
          pageNumber: m.startPage,
          charLen: m.charLen,
          limit: budget.maxSingleBlockChars,
        });
        throw new PdfImportError('CHAPTER_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入');
      }
      const exceedsPages = m.startPage >= windowStart + step;
      const exceedsChars = buf.length > 0 && bufChars + m.charLen > budget.maxChapterChars;
      if (buf.length > 0 && (exceedsPages || exceedsChars)) {
        flushSub();
        windowStart = m.startPage;
      }
      if (buf.length === 0) windowStart = m.startPage;
      buf.push(m);
      bufChars += m.charLen;
    }
    flushSub();
  }

  return { strategy, slices: bounded };
}

/* ------------------------------------------------------------------ */
/* 启动恢复与残留暂存清理（幂等）                                       */
/* ------------------------------------------------------------------ */

export interface RecoverStalePdfImportsResult {
  scanned: number;
  cleaned: number;
  skippedActive: number;
  failed: number;
}

export interface RecoverDeps {
  dbAdapter?: PdfImportDbAdapter;
  lockAdapter?: PdfLockAdapter;
}

/**
 * 幂等扫描 db.settings 中的 PDF 导入清单：
 * 仅在非阻塞拿到对应 runId 锁（确认无活跃标签页持有）后，按该任务暂存前缀清理并移除清单；
 * 严禁调用 deleteBook()，绝不触碰任何已发布书籍、进度、翻译或生词记录。
 */
export async function recoverStalePdfImports(
  deps?: RecoverDeps,
): Promise<RecoverStalePdfImportsResult> {
  const dbAdapter = deps?.dbAdapter ?? createDexieImportDbAdapter();
  const lockAdapter = deps?.lockAdapter ?? createWebLockAdapter();

  const manifests = await dbAdapter.listManifestSettings();
  const result: RecoverStalePdfImportsResult = {
    scanned: manifests.length,
    cleaned: 0,
    skippedActive: 0,
    failed: 0,
  };

  if (manifests.length === 0 || !lockAdapter.supported) {
    result.skippedActive = manifests.length;
    return result;
  }

  for (const { key, value: manifest } of manifests) {
    if (
      !key.startsWith(PDF_IMPORT_MANIFEST_PREFIX) ||
      !manifest.runId ||
      typeof manifest.stagePrefix !== 'string' ||
      !manifest.stagePrefix.startsWith(PDF_STAGE_PREFIX) ||
      typeof manifest.rawBookId !== 'string' ||
      !manifest.rawBookId.startsWith(PDF_STAGE_PREFIX) ||
      typeof manifest.readyBookId !== 'string' ||
      !manifest.readyBookId.startsWith(PDF_STAGE_PREFIX)
    ) {
      console.warn('[pdf-recovery] 跳过非法暂存清单（前缀校验不通过）：', key, manifest);
      continue;
    }
    try {
      await lockAdapter.request(
        `${PDF_RUN_LOCK_PREFIX}${manifest.runId}`,
        { ifAvailable: true },
        async (granted) => {
          if (!granted) {
            result.skippedActive++;
            return;
          }
          await dbAdapter.deleteChaptersByBookId(manifest.rawBookId);
          await dbAdapter.deleteChaptersByBookId(manifest.readyBookId);
          await dbAdapter.deleteSetting(key);
          result.cleaned++;
        },
      );
    } catch (err) {
      console.warn('[pdf-recovery] 清理暂存失败，保留清单供下次重试：', key, err);
      result.failed++;
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* 三阶段有界分批导入主流程                                             */
/* ------------------------------------------------------------------ */

export interface RunBatchedPdfImportOptions {
  bookId: string;
  source: PdfPageSource;
  signal?: AbortSignal;
  onProgress?: ImportProgressCallback;
  layoutConfig?: Partial<PdfLayoutConfig>;
  budget?: Partial<PdfImportBudget>;
  dbAdapter?: PdfImportDbAdapter;
  lockAdapter?: PdfLockAdapter;
  storageEstimate?: () => Promise<{ usage?: number; quota?: number } | undefined>;
}

export interface RunBatchedPdfImportResult {
  book: Book;
  alreadyExisted: boolean;
  coverUpdated?: boolean;
  importNote?: string;
  usedFallbackSinglePass?: boolean;
}

function reportProgress(
  onProgress: ImportProgressCallback | undefined,
  detail: PdfImportProgress,
): void {
  onProgress?.(detail.message, detail);
}

/** 无 Web Locks 时的显式降级路径（有界单次内存解析，不使用不可靠时间戳锁） */
async function runSinglePassFallbackImport(
  opts: RunBatchedPdfImportOptions,
  dbAdapter: PdfImportDbAdapter,
  budget: PdfImportBudget,
): Promise<RunBatchedPdfImportResult> {
  const { bookId, source, signal, onProgress, layoutConfig } = opts;
  const fallbackBudget: PdfImportBudget = {
    ...budget,
    maxTotalChars: Math.min(budget.maxTotalChars, budget.maxSinglePassFallbackChars),
  };

  throwIfAborted(signal);
  const existing = await dbAdapter.getBook(bookId);
  if (existing) {
    return { book: existing, alreadyExisted: true, coverUpdated: false, usedFallbackSinglePass: true };
  }

  const numPages = source.numPages;
  const totalDeadline = performance.now() + fallbackBudget.maxTotalTimeoutMs;

  reportProgress(onProgress, {
    stage: 'sampling',
    percent: 3,
    totalPages: numPages,
    message: '正在分析 PDF 版面…',
  });

  const sampleNums = selectHeaderFooterSamplePages(numPages, fallbackBudget.maxSamplePages);
  const sampledPages: PdfPageData[] = [];
  for (const pNum of sampleNums) {
    throwIfAborted(signal);
    const extracted = await source.extractPage(pNum, {
      signal,
      timeoutMs: fallbackBudget.maxPageTimeoutMs,
      maxItemsPerPage: fallbackBudget.maxItemsPerPage,
      maxCharsPerPage: fallbackBudget.maxCharsPerPage,
    });
    sampledPages.push(extracted.pageData);
  }
  const templates = extractHeaderFooterTemplates(sampledPages, numPages, layoutConfig);

  const assembler = new PdfChapterAssembler({
    bookId,
    bookTitle: source.title,
    totalPages: numPages,
    outline: source.outline,
    templates,
    layoutConfig: { ...DEFAULT_PDF_LAYOUT_CONFIG, ...layoutConfig },
    budget: fallbackBudget,
  });

  let cover: string | undefined;
  let lastYield = performance.now();

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    throwIfAborted(signal);
    if (performance.now() > totalDeadline) {
      console.error('[pdf] 降级路径总耗时超限：', {
        maxTotalTimeoutMs: fallbackBudget.maxTotalTimeoutMs,
      });
      throw new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止');
    }
    if (pageNum === 1 || pageNum === numPages || performance.now() - lastYield >= YIELD_INTERVAL_MS) {
      const pct = Math.min(90, Math.round(5 + (pageNum / numPages) * 85));
      reportProgress(onProgress, {
        stage: 'extracting',
        percent: pct,
        currentPage: pageNum,
        totalPages: numPages,
        message: `正在解析 PDF ${pageNum}/${numPages} 页`,
      });
      if (pageNum > 1) {
        await yieldToMainThread();
        lastYield = performance.now();
      }
    }

    const extracted = await source.extractPage(pageNum, {
      signal,
      timeoutMs: fallbackBudget.maxPageTimeoutMs,
      maxItemsPerPage: fallbackBudget.maxItemsPerPage,
      maxCharsPerPage: fallbackBudget.maxCharsPerPage,
      renderCover: pageNum === 1,
    });
    if (pageNum === 1 && extracted.cover) cover = extracted.cover;
    assembler.pushPage(extracted.pageData);
  }

  throwIfAborted(signal);
  const assembled = assembler.finalize();

  const finalBook: Book = {
    id: bookId,
    title: source.title,
    ...(source.author ? { author: source.author } : {}),
    ...(cover ? { cover } : {}),
    format: 'pdf',
    chapters: assembled.chapterMetas,
    addedAt: Date.now(),
  };

  reportProgress(onProgress, {
    stage: 'publishing',
    percent: 98,
    totalPages: numPages,
    message: '正在保存书籍到本地…',
  });

  throwIfAborted(signal);
  let pubRes: { book: Book; alreadyExisted: boolean };
  try {
    pubRes = await dbAdapter.runSinglePassPublish(finalBook, assembled.chapters);
  } catch (err) {
    wrapDbError(err);
  }

  reportProgress(onProgress, {
    stage: 'done',
    percent: 100,
    currentPage: numPages,
    totalPages: numPages,
    message: `已导入《${pubRes.book.title}》`,
  });

  return {
    book: pubRes.book,
    alreadyExisted: pubRes.alreadyExisted,
    usedFallbackSinglePass: true,
    ...(!pubRes.alreadyExisted && assembled.suspectedTwoColumn
      ? { importNote: '检测到可能是双栏排版，文字顺序可能错乱' }
      : {}),
  };
}

/**
 * 三阶段严格有界分批导入：
 * - 阶段 A：轻采样页眉/页脚 → 分批提取排版并落盘至 __pdf_stage__:<runId>:raw；
 * - 阶段 B：事务外按轻量元数据定章、分批读取 :raw 组装完整 Chapter 写入 :ready，随后删除 :raw；
 * - 阶段 C：单一纯数据库原子事务将 :ready 切片搬运到正式 bookId、校验连续性、books.add、删除清单。
 */
export async function runBatchedPdfImport(
  opts: RunBatchedPdfImportOptions,
): Promise<RunBatchedPdfImportResult> {
  const dbAdapter = opts.dbAdapter ?? createDexieImportDbAdapter();
  const lockAdapter = opts.lockAdapter ?? createWebLockAdapter();
  const budget: PdfImportBudget = { ...DEFAULT_PDF_IMPORT_BUDGET, ...opts.budget };
  const layoutCfg: PdfLayoutConfig = { ...DEFAULT_PDF_LAYOUT_CONFIG, ...opts.layoutConfig };

  // 不支持 Web Locks 时显式降级到有界单次内存路径（不使用不可靠时间戳锁）
  if (!lockAdapter.supported) {
    return runSinglePassFallbackImport(opts, dbAdapter, budget);
  }

  const { bookId, source, signal, onProgress } = opts;
  const runId = generateRunId();
  const stagePrefix = `${PDF_STAGE_PREFIX}${runId}`;
  const rawBookId = `${stagePrefix}:raw`;
  const readyBookId = `${stagePrefix}:ready`;
  const manifestKey = `${PDF_IMPORT_MANIFEST_PREFIX}${runId}`;

  return lockAdapter.request(`${PDF_RUN_LOCK_PREFIX}${runId}`, { signal }, async () => {
    throwIfAborted(signal);

    // 判重短路：正式书架已有该 bookId 时直接返回，避免重复解析大 PDF
    const existingBefore = await dbAdapter.getBook(bookId);
    if (existingBefore) {
      return { book: existingBefore, alreadyExisted: true, coverUpdated: false };
    }

    const numPages = source.numPages;
    const totalDeadline = performance.now() + budget.maxTotalTimeoutMs;
    const nowStart = Date.now();
    let manifestCreated = false;
    let published = false;
    let inFlightWrite: Promise<void> = Promise.resolve();

    const trackWrite = async (fn: () => Promise<void>): Promise<void> => {
      const p = fn();
      inFlightWrite = p.catch(() => {});
      try {
        await p;
      } catch (err) {
        wrapDbError(err);
      }
    };

    try {
      /* ---------------- 阶段 A：轻采样 + 分批提取落盘 :raw ---------------- */
      reportProgress(onProgress, {
        stage: 'sampling',
        percent: 3,
        totalPages: numPages,
        message: '正在分析 PDF 版面…',
      });

      const sampleNums = selectHeaderFooterSamplePages(numPages, budget.maxSamplePages);
      const sampledPages: PdfPageData[] = [];
      for (const pNum of sampleNums) {
        throwIfAborted(signal);
        const extracted = await source.extractPage(pNum, {
          signal,
          timeoutMs: budget.maxPageTimeoutMs,
          maxItemsPerPage: budget.maxItemsPerPage,
          maxCharsPerPage: budget.maxCharsPerPage,
        });
        sampledPages.push(extracted.pageData);
      }
      const templates = extractHeaderFooterTemplates(sampledPages, numPages, layoutCfg);

      // 内存中只保留轻量元数据 + 当前单批原始段落 + 单个未闭合 carry
      const metaList: LightweightParaMeta[] = [];
      let rawBatchIndex = 0;
      let batchParagraphs: Paragraph[] = [];
      let batchPages = 0;
      let batchChars = 0;
      let batchItems = 0;
      let totalChars = 0;
      let stagingBytes = 0;
      let nonEmptyPages = 0;
      let twoColumnPages = 0;
      let cover: string | undefined;
      let pendingCarry: PdfCrossPageCarry | null = null;
      let lastYield = performance.now();

      const pushClosedToBatch = (rec: {
        text: string;
        startPage: number;
        endPage: number;
        isHeading: boolean;
      }) => {
        if (isDeterministicPageMarker(rec.text)) return;
        const offsetInBatch = batchParagraphs.length;
        batchParagraphs.push({
          id: `${rawBookId}:b${rawBatchIndex}:${offsetInBatch}`,
          html: '',
          text: rec.text,
          hash: '',
        });
        metaList.push({
          rawBatchIndex,
          offsetInBatch,
          startPage: rec.startPage,
          endPage: rec.endPage,
          charLen: rec.text.length,
          isHeading: rec.isHeading,
          ...(rec.isHeading ? { headingText: rec.text } : {}),
        });
      };

      const flushRawBatch = async (processedPages: number) => {
        if (batchParagraphs.length === 0) {
          batchPages = 0;
          batchChars = 0;
          batchItems = 0;
          return;
        }
        throwIfAborted(signal);

        const batchIdx = rawBatchIndex;
        const parasToWrite = batchParagraphs;
        const approxBytes = parasToWrite.reduce((sum, p) => sum + p.text.length * 2 + 64, 128);
        stagingBytes += approxBytes;
        if (stagingBytes > budget.maxStagingBytes) {
          console.error('[pdf] 暂存数据量超限（:raw）：', {
            stagingBytes,
            limit: budget.maxStagingBytes,
          });
          throw new PdfImportError('STORAGE_QUOTA_EXCEEDED', '存储空间不足，无法导入这个 PDF');
        }

        const stageChapter: Chapter = {
          id: `${rawBookId}:b${batchIdx}`,
          bookId: rawBookId,
          index: batchIdx,
          title: `raw-${batchIdx}`,
          paragraphs: parasToWrite,
        };
        const manifest: PdfImportManifest = {
          runId,
          bookId,
          stagePrefix,
          rawBookId,
          readyBookId,
          status: 'staging_raw',
          totalPages: numPages,
          processedPages,
          rawBatchCount: batchIdx + 1,
          readyChapterCount: 0,
          createdAt: nowStart,
          updatedAt: Date.now(),
        };

        // 先释放本地引用再落盘，确保内存只保留单批工作集
        rawBatchIndex++;
        batchParagraphs = [];
        batchPages = 0;
        batchChars = 0;
        batchItems = 0;

        manifestCreated = true;
        await trackWrite(() =>
          dbAdapter.putChaptersAndManifest([stageChapter], manifestKey, manifest),
        );
      };

      for (let pageNum = 1; pageNum <= numPages; pageNum++) {
        throwIfAborted(signal);
        if (performance.now() > totalDeadline) {
          console.error('[pdf] 分批解析总耗时超限：', {
            maxTotalTimeoutMs: budget.maxTotalTimeoutMs,
          });
          throw new PdfImportError('TIMEOUT', '这个 PDF 处理时间太长，已停止');
        }

        if (
          pageNum === 1 ||
          pageNum === numPages ||
          performance.now() - lastYield >= YIELD_INTERVAL_MS
        ) {
          const pct = Math.min(90, Math.round(5 + (pageNum / numPages) * 85));
          reportProgress(onProgress, {
            stage: 'extracting',
            percent: pct,
            currentPage: pageNum,
            totalPages: numPages,
            message: `正在解析 PDF ${pageNum}/${numPages} 页`,
          });
          if (pageNum > 1) {
            await yieldToMainThread();
            lastYield = performance.now();
          }
        }

        const extracted = await source.extractPage(pageNum, {
          signal,
          timeoutMs: budget.maxPageTimeoutMs,
          maxItemsPerPage: budget.maxItemsPerPage,
          maxCharsPerPage: budget.maxCharsPerPage,
          renderCover: pageNum === 1,
        });
        if (pageNum === 1 && extracted.cover) {
          cover = extracted.cover;
        }

        const out = analyzePdfPageIncremental(extracted.pageData, {
          templates,
          carry: pendingCarry,
          config: layoutCfg,
          budget,
        });

        if (out.charCount > budget.maxSingleBlockChars) {
          console.error('[pdf] 单页文本块超限：', {
            pageNumber: pageNum,
            charCount: out.charCount,
            limit: budget.maxSingleBlockChars,
          });
          throw new PdfImportError('CHAPTER_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入');
        }

        totalChars += out.charCount;
        if (totalChars > budget.maxTotalChars) {
          console.error('[pdf] 累计提取字符超限：', {
            totalChars,
            limit: budget.maxTotalChars,
          });
          throw new PdfImportError('CHAR_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入');
        }

        if (out.hasBodyText) {
          nonEmptyPages++;
          if (out.suspectedTwoColumn) twoColumnPages++;
        }

        if (out.mergedPrevCarry && pendingCarry && out.mergedCarryText !== undefined) {
          const prevCarry: PdfCrossPageCarry = pendingCarry;
          pendingCarry = {
            ...prevCarry,
            text: out.mergedCarryText,
            lastPage: pageNum,
            endedWithTerminalPunct: Boolean(out.mergedCarryEndedWithTerminalPunct),
          };
          if (out.paragraphs.length > 0) {
            // 后续还有新段落，原 carry 正式闭合
            pushClosedToBatch({
              text: pendingCarry.text,
              startPage: pendingCarry.startPage,
              endPage: pendingCarry.lastPage,
              isHeading: pendingCarry.isHeading,
            });
            pendingCarry = null;
          }
        } else if (pendingCarry) {
          // 未发生跨页合并（含遇到空白页），原 carry 正式闭合
          pushClosedToBatch({
            text: pendingCarry.text,
            startPage: pendingCarry.startPage,
            endPage: pendingCarry.lastPage,
            isHeading: pendingCarry.isHeading,
          });
          pendingCarry = null;
        }

        if (out.paragraphs.length > 0) {
          for (let i = 0; i < out.paragraphs.length - 1; i++) {
            const p = out.paragraphs[i];
            pushClosedToBatch({
              text: p.text,
              startPage: p.startPage,
              endPage: p.endPage,
              isHeading: p.isHeading,
            });
          }
          const tail = out.paragraphs[out.paragraphs.length - 1];
          pendingCarry = {
            text: tail.text,
            startPage: tail.startPage,
            lastPage: pageNum,
            endedWithTerminalPunct: tail.endedWithTerminalPunct,
            startsWithIndent: tail.startsWithIndent,
            isHeading: tail.isHeading,
          };
        }

        batchPages++;
        batchChars += out.charCount;
        batchItems += out.itemCount;

        if (
          batchPages >= budget.maxPagesPerBatch ||
          batchChars >= budget.maxCharsPerBatch ||
          batchItems >= budget.maxItemsPerBatch
        ) {
          await flushRawBatch(pageNum);
        }
      }

      // 刷出最后一个未闭合段落与尾批
      if (pendingCarry) {
        pushClosedToBatch({
          text: pendingCarry.text,
          startPage: pendingCarry.startPage,
          endPage: pendingCarry.lastPage,
          isHeading: pendingCarry.isHeading,
        });
        pendingCarry = null;
      }
      await flushRawBatch(numPages);

      if (metaList.length === 0) {
        throw new PdfImportError('NO_READABLE_TEXT', '没有找到可读的文字，可能是扫描版 PDF');
      }

      /* ---------------- 阶段 B：事务外分批组装就绪章节 :ready ---------------- */
      throwIfAborted(signal);
      reportProgress(onProgress, {
        stage: 'assembling',
        percent: 91,
        currentPage: numPages,
        totalPages: numPages,
        message: '正在组装章节结构…',
      });

      const plan = planChaptersFromMeta(metaList, source.outline, numPages, source.title, budget);
      const chapterMetas: ChapterMeta[] = [];
      let readyStagingBytes = 0;
      let readyBuffer: Chapter[] = [];

      // 最多缓存 2 个 :raw 批次，严格控制组装期内存峰值
      const rawCache = new Map<number, Chapter>();
      const loadRawBatch = async (batchIdx: number): Promise<Chapter | undefined> => {
        const hit = rawCache.get(batchIdx);
        if (hit) return hit;
        if (rawCache.size >= 2) {
          const oldestKey = rawCache.keys().next().value;
          if (oldestKey !== undefined) rawCache.delete(oldestKey);
        }
        const loaded = await dbAdapter.getChapterByIndex(rawBookId, batchIdx);
        if (loaded) rawCache.set(batchIdx, loaded);
        return loaded;
      };

      const flushReadyBuffer = async (readyCount: number) => {
        if (readyBuffer.length === 0) return;
        throwIfAborted(signal);
        const toWrite = readyBuffer;
        readyBuffer = [];
        const manifest: PdfImportManifest = {
          runId,
          bookId,
          stagePrefix,
          rawBookId,
          readyBookId,
          status: 'assembling_ready',
          totalPages: numPages,
          processedPages: numPages,
          rawBatchCount: rawBatchIndex,
          readyChapterCount: readyCount,
          createdAt: nowStart,
          updatedAt: Date.now(),
        };
        await trackWrite(() => dbAdapter.putChaptersAndManifest(toWrite, manifestKey, manifest));
      };

      lastYield = performance.now();
      for (let sIdx = 0; sIdx < plan.slices.length; sIdx++) {
        throwIfAborted(signal);
        if (performance.now() - lastYield >= YIELD_INTERVAL_MS) {
          const pct = Math.min(96, Math.round(91 + ((sIdx + 1) / plan.slices.length) * 5));
          reportProgress(onProgress, {
            stage: 'assembling',
            percent: pct,
            currentPage: numPages,
            totalPages: numPages,
            message: `正在组装章节 (${sIdx + 1}/${plan.slices.length})…`,
          });
          await yieldToMainThread();
          lastYield = performance.now();
        }

        const slice = plan.slices[sIdx];
        const chIndex = chapterMetas.length;
        const finalChapterId = `${bookId}:c${chIndex}`;
        const paragraphs: Paragraph[] = [];

        for (const meta of slice.metas) {
          const rawCh = await loadRawBatch(meta.rawBatchIndex);
          const rawPara = rawCh?.paragraphs[meta.offsetInBatch];
          if (!rawPara || !rawPara.text) continue;

          const pieces = splitLongParagraph(rawPara.text, layoutCfg.maxParagraphLength);
          for (const text of pieces) {
            const html = `<p>${escapeHtml(text)}</p>`;
            paragraphs.push({
              id: `${finalChapterId}:${paragraphs.length}`,
              html,
              text,
              hash: cyrb53(text),
            });
            readyStagingBytes += (html.length + text.length) * 2 + 64;
          }
        }

        if (paragraphs.length === 0) continue;

        if (readyStagingBytes > budget.maxStagingBytes) {
          console.error('[pdf] 暂存数据量超限（:ready）：', {
            readyStagingBytes,
            limit: budget.maxStagingBytes,
          });
          throw new PdfImportError('STORAGE_QUOTA_EXCEEDED', '存储空间不足，无法导入这个 PDF');
        }

        const title = slice.title || `第 ${chIndex + 1} 章`;
        chapterMetas.push({ id: finalChapterId, index: chIndex, title });
        readyBuffer.push({
          id: `${readyBookId}:c${chIndex}`,
          bookId: readyBookId,
          index: chIndex,
          title,
          paragraphs,
        });

        if (readyBuffer.length >= READY_WRITE_BATCH_CHAPTERS) {
          await flushReadyBuffer(chapterMetas.length);
        }
      }

      await flushReadyBuffer(chapterMetas.length);
      rawCache.clear();

      if (chapterMetas.length === 0) {
        throw new PdfImportError('NO_READABLE_TEXT', '没有找到可读的文字，可能是扫描版 PDF');
      }

      // 组装完成后立即删除 :raw 释放磁盘空间
      await trackWrite(() => dbAdapter.deleteChaptersByBookId(rawBookId));

      /* ---------------- 阶段 C：纯数据库原子发布事务 ---------------- */
      throwIfAborted(signal);
      reportProgress(onProgress, {
        stage: 'publishing',
        percent: 98,
        currentPage: numPages,
        totalPages: numPages,
        message: '正在保存书籍到本地…',
      });

      // 存储余量预检查（不可用时不阻断，仍以真实捕获 QuotaExceededError 为准）
      const estimateFn =
        opts.storageEstimate ??
        (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function'
          ? () => navigator.storage.estimate()
          : undefined);
      if (estimateFn) {
        try {
          const est = await estimateFn();
          if (
            est &&
            typeof est.quota === 'number' &&
            typeof est.usage === 'number' &&
            est.quota > 0 &&
            est.quota - est.usage < readyStagingBytes * 1.2
          ) {
            console.error('[pdf] 存储余量不足：', {
              quota: est.quota,
              usage: est.usage,
              needed: Math.round(readyStagingBytes * 1.2),
            });
            throw new PdfImportError('STORAGE_QUOTA_EXCEEDED', '存储空间不足，无法导入这个 PDF');
          }
        } catch (err) {
          if (err instanceof PdfImportError) throw err;
        }
      }

      throwIfAborted(signal);

      const finalBook: Book = {
        id: bookId,
        title: source.title,
        ...(source.author ? { author: source.author } : {}),
        ...(cover ? { cover } : {}),
        format: 'pdf',
        chapters: chapterMetas,
        addedAt: Date.now(),
      };

      const expectedCount = chapterMetas.length;
      const sliceSize = Math.max(1, budget.publishBatchChapters);

      // 获取 bookId 专属发布锁，防止同文件并发发布冲突
      const publishResult = await lockAdapter.request(
        `${PDF_BOOK_LOCK_PREFIX}${bookId}`,
        { signal },
        async () => {
          throwIfAborted(signal);
          try {
            return await dbAdapter.runPublishTransaction(async (tx) => {
              // 1. 再次判重：已有正式书籍时中止发布且绝不触碰已有书籍
              const existing = await tx.getBook(bookId);
              if (existing) {
                return { book: existing, alreadyExisted: true };
              }

              // 2. 纯 IDB 切片搬运 :ready → 正式 bookId 并同步删除暂存切片
              let copied = 0;
              for (let start = 0; start < expectedCount; start += sliceSize) {
                const end = Math.min(expectedCount, start + sliceSize);
                const stagedSlice = await tx.getChaptersSlice(readyBookId, start, end);
                const finalSlice: Chapter[] = [];
                const deleteIds: string[] = [];

                for (const ch of stagedSlice) {
                  if (ch.index !== copied) {
                    throw new Error(`章节索引不连续：期望 ${copied}，实际 ${ch.index}`);
                  }
                  deleteIds.push(ch.id);
                  finalSlice.push({
                    id: `${bookId}:c${ch.index}`,
                    bookId,
                    index: ch.index,
                    title: ch.title,
                    paragraphs: ch.paragraphs,
                  });
                  copied++;
                }

                await tx.bulkAddChapters(finalSlice);
                await tx.bulkDeleteChapterIds(deleteIds);
              }

              // 3. 校验最终章节数完整性后以 add 写入（禁止覆盖式 put）
              if (copied !== expectedCount) {
                throw new Error(`章节数量不完整：期望 ${expectedCount}，实际 ${copied}`);
              }
              await tx.addBook(finalBook);

              // 4. 删除任务清单
              await tx.deleteSetting(manifestKey);
              return { book: finalBook, alreadyExisted: false };
            });
          } catch (err) {
            wrapDbError(err);
          }
        },
      );

      if (!publishResult.alreadyExisted) {
        published = true;
      }

      const suspectedTwoColumn =
        nonEmptyPages > 0 && twoColumnPages / nonEmptyPages >= layoutCfg.twoColumnMinPageRatio;

      // 发布事务提交完成后才上报 100%（此后即使 signal 被取消也不回滚）
      reportProgress(onProgress, {
        stage: 'done',
        percent: 100,
        currentPage: numPages,
        totalPages: numPages,
        message: publishResult.alreadyExisted
          ? `《${publishResult.book.title}》已在书架中`
          : `已导入《${publishResult.book.title}》`,
      });

      return {
        book: publishResult.book,
        alreadyExisted: publishResult.alreadyExisted,
        coverUpdated: false,
        ...(!publishResult.alreadyExisted && suspectedTwoColumn
          ? { importNote: '检测到可能是双栏排版，文字顺序可能错乱' }
          : {}),
      };
    } finally {
      // 等待在途写事务结束再清理暂存
      await inFlightWrite;
      if (!published && manifestCreated) {
        try {
          await dbAdapter.deleteChaptersByBookId(rawBookId);
          await dbAdapter.deleteChaptersByBookId(readyBookId);
          await dbAdapter.deleteSetting(manifestKey);
        } catch (cleanupErr) {
          // 清理失败时保留清单，供下次启动 recoverStalePdfImports() 重试
          console.warn('[pdf-import] 暂存清理失败，保留清单待下次恢复：', manifestKey, cleanupErr);
        }
      }
    }
  });
}
