import assert from 'node:assert/strict';
import test from 'node:test';
import { exportBackup } from '../src/core/backup';
import { db } from '../src/core/db';
import { cyrb53 } from '../src/core/parsers/common';
import { assertFileSizeBeforeRead, parseBookFile } from '../src/core/parsers/index';
import type { PdfExtractedPage, PdfExtractPageOptions, PdfPageSource } from '../src/core/parsers/pdf';
import {
  PdfImportError,
  type PdfImportManifest,
  type PdfImportProgress,
  type PdfOutlineAnchor,
} from '../src/core/parsers/pdfImportTypes';
import {
  PDF_IMPORT_MANIFEST_PREFIX,
  PDF_RUN_LOCK_PREFIX,
  PDF_STAGE_PREFIX,
  createInMemoryLockAdapter,
  recoverStalePdfImports,
  runBatchedPdfImport,
  type PdfImportDbAdapter,
  type PdfLockAdapter,
  type PdfPublishTx,
} from '../src/core/pdfImportSession';
import type { Book, Chapter, Progress } from '../src/core/types';

/* ------------------------------------------------------------------ */
/* 测试用内存存储适配器与合成页流工厂                                   */
/* ------------------------------------------------------------------ */

interface FaultHooks {
  onPutStaging?: (chapters: Chapter[], manifest: PdfImportManifest) => Promise<void> | void;
  onDeleteStaging?: (bookId: string) => Promise<void> | void;
  onBeforePublish?: () => Promise<void> | void;
}

class InMemoryImportStore {
  readonly books = new Map<string, Book>();
  readonly chapters = new Map<string, Chapter>();
  readonly progress = new Map<string, Progress>();
  readonly settings = new Map<string, unknown>();
  hooks: FaultHooks = {};

  listBooks(): Book[] {
    return Array.from(this.books.values()).sort((a, b) => b.addedAt - a.addedAt);
  }

  chaptersByBookId(bookId: string): Chapter[] {
    return Array.from(this.chapters.values())
      .filter((c) => c.bookId === bookId)
      .sort((a, b) => a.index - b.index);
  }

  stagingChapterCount(): number {
    return Array.from(this.chapters.values()).filter((c) => c.bookId.startsWith(PDF_STAGE_PREFIX))
      .length;
  }

  manifestCount(): number {
    return Array.from(this.settings.keys()).filter((k) => k.startsWith(PDF_IMPORT_MANIFEST_PREFIX))
      .length;
  }

  toDbAdapter(): PdfImportDbAdapter {
    return {
      getBook: async (bookId) => this.books.get(bookId),
      putChaptersAndManifest: async (chapters, manifestKey, manifest) => {
        if (this.hooks.onPutStaging) {
          await this.hooks.onPutStaging(chapters, manifest);
        }
        for (const ch of chapters) {
          this.chapters.set(ch.id, ch);
        }
        this.settings.set(manifestKey, manifest);
      },
      getChapterByIndex: async (bookId, index) => {
        for (const ch of this.chapters.values()) {
          if (ch.bookId === bookId && ch.index === index) return ch;
        }
        return undefined;
      },
      deleteChaptersByBookId: async (bookId) => {
        if (this.hooks.onDeleteStaging) {
          await this.hooks.onDeleteStaging(bookId);
        }
        for (const [id, ch] of this.chapters.entries()) {
          if (ch.bookId === bookId) this.chapters.delete(id);
        }
      },
      listManifestSettings: async () => {
        const out: Array<{ key: string; value: PdfImportManifest }> = [];
        for (const [key, value] of this.settings.entries()) {
          if (key.startsWith(PDF_IMPORT_MANIFEST_PREFIX)) {
            out.push({ key, value: value as PdfImportManifest });
          }
        }
        return out;
      },
      deleteSetting: async (key) => {
        this.settings.delete(key);
      },
      runPublishTransaction: async <T,>(fn: (tx: PdfPublishTx) => Promise<T>): Promise<T> => {
        if (this.hooks.onBeforePublish) {
          await this.hooks.onBeforePublish();
        }
        const snapBooks = new Map(this.books);
        const snapChapters = new Map(this.chapters);
        const snapSettings = new Map(this.settings);
        const tx: PdfPublishTx = {
          getBook: async (id) => this.books.get(id),
          addBook: async (book) => {
            if (this.books.has(book.id)) {
              throw new Error(`ConstraintError: book ${book.id} already exists`);
            }
            this.books.set(book.id, book);
          },
          getChaptersSlice: async (bookId, startIndex, endIndexExclusive) =>
            this.chaptersByBookId(bookId).filter(
              (c) => c.index >= startIndex && c.index < endIndexExclusive,
            ),
          bulkAddChapters: async (chapters) => {
            for (const ch of chapters) {
              if (this.chapters.has(ch.id)) {
                throw new Error(`ConstraintError: chapter ${ch.id} already exists`);
              }
              this.chapters.set(ch.id, ch);
            }
          },
          bulkDeleteChapterIds: async (ids) => {
            for (const id of ids) this.chapters.delete(id);
          },
          deleteSetting: async (key) => {
            this.settings.delete(key);
          },
        };
        try {
          return await fn(tx);
        } catch (err) {
          this.books.clear();
          for (const [k, v] of snapBooks) this.books.set(k, v);
          this.chapters.clear();
          for (const [k, v] of snapChapters) this.chapters.set(k, v);
          this.settings.clear();
          for (const [k, v] of snapSettings) this.settings.set(k, v);
          throw err;
        }
      },
      runSinglePassPublish: async (book, chapters) => {
        const existing = this.books.get(book.id);
        if (existing) return { book: existing, alreadyExisted: true };
        this.books.set(book.id, book);
        for (const ch of chapters) this.chapters.set(ch.id, ch);
        return { book, alreadyExisted: false };
      },
    };
  }
}

function createSyntheticSource(opts: {
  numPages: number;
  title?: string;
  outline?: PdfOutlineAnchor[];
  pageText?: (pageNum: number) => string;
  onExtractPage?: (pageNum: number, extractOpts?: PdfExtractPageOptions) => Promise<void> | void;
}): PdfPageSource {
  return {
    numPages: opts.numPages,
    title: opts.title ?? 'Synthetic PDF',
    outline: opts.outline ?? [],
    async extractPage(pageNumber: number, extractOpts?: PdfExtractPageOptions): Promise<PdfExtractedPage> {
      if (extractOpts?.signal?.aborted) {
        throw new PdfImportError('CANCELLED', '已取消 PDF 导入');
      }
      if (opts.onExtractPage) {
        await opts.onExtractPage(pageNumber, extractOpts);
      }
      const text = opts.pageText ? opts.pageText(pageNumber) : `Page ${pageNumber} readable body text.`;
      return {
        pageData: {
          pageNumber,
          width: 600,
          height: 800,
          items: text ? [{ str: text, x: 60, y: 700, width: 320, height: 12 }] : [],
        },
      };
    },
    async destroy() {},
  };
}

/* ------------------------------------------------------------------ */
/* 1. 正常发布与半成品不可见                                            */
/* ------------------------------------------------------------------ */

test('矩阵1：分批解析中半成品不可见，发布前不上报 100%，提交后章节索引与哈希完整且零残留', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();
  const seenBooksDuringStaging: number[] = [];
  const progressEvents: PdfImportProgress[] = [];

  store.hooks.onPutStaging = () => {
    seenBooksDuringStaging.push(store.listBooks().length);
  };

  const source = createSyntheticSource({ numPages: 45, title: 'Multi-Batch Book' });
  const res = await runBatchedPdfImport({
    bookId: 'pdf-book-1',
    source,
    dbAdapter: store.toDbAdapter(),
    lockAdapter: locks,
    budget: { maxPagesPerBatch: 15 },
    onProgress: (_msg, detail) => {
      if (detail) {
        progressEvents.push(detail);
        if (detail.stage !== 'done') {
          assert.ok(detail.percent < 100, `非 done 阶段不得上报 100%：${detail.stage}=${detail.percent}`);
        }
      }
    },
  });

  assert.equal(res.alreadyExisted, false);
  assert.ok(seenBooksDuringStaging.length >= 3);
  assert.ok(seenBooksDuringStaging.every((count) => count === 0));
  assert.equal(store.listBooks().length, 1);
  assert.equal(store.stagingChapterCount(), 0);
  assert.equal(store.manifestCount(), 0);
  assert.equal(progressEvents[progressEvents.length - 1]?.percent, 100);

  const chapters = store.chaptersByBookId('pdf-book-1');
  assert.equal(chapters.length, 5); // 45 页 / 每 10 页 1 章 = 5 章
  chapters.forEach((ch, idx) => {
    assert.equal(ch.index, idx);
    assert.equal(ch.id, `pdf-book-1:c${idx}`);
    for (const p of ch.paragraphs) {
      assert.equal(p.hash, cyrb53(p.text));
    }
  });
});

/* ------------------------------------------------------------------ */
/* 2. 各阶段取消与零残留 + 发布提交后取消不回滚                         */
/* ------------------------------------------------------------------ */

test('矩阵2：加载/采样/提取/暂存/组装/发布前取消均零残留；发布后取消不删除正式书籍', async () => {
  const stages: Array<'before' | 'sampling' | 'extracting' | 'raw_write' | 'ready_write' | 'before_publish'> = [
    'before',
    'sampling',
    'extracting',
    'raw_write',
    'ready_write',
    'before_publish',
  ];

  for (const stage of stages) {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    const ac = new AbortController();
    let extractCalls = 0;

    if (stage === 'before') ac.abort();

    store.hooks.onPutStaging = (_chs, manifest) => {
      if (stage === 'raw_write' && manifest.status === 'staging_raw') {
        ac.abort();
      }
      if (stage === 'ready_write' && manifest.status === 'assembling_ready') {
        ac.abort();
      }
    };

    const source = createSyntheticSource({
      numPages: 25,
      onExtractPage: () => {
        extractCalls++;
        if (stage === 'sampling' && extractCalls === 2) ac.abort();
        if (stage === 'extracting' && extractCalls === 28) ac.abort();
      },
    });

    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: `cancel-${stage}`,
          source,
          signal: ac.signal,
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
          budget: { maxPagesPerBatch: 10 },
          onProgress: (_msg, detail) => {
            if (stage === 'before_publish' && detail?.stage === 'publishing') {
              ac.abort();
            }
          },
        }),
      (err: unknown) => err instanceof PdfImportError && err.code === 'CANCELLED',
    );

    assert.equal(store.listBooks().length, 0, `stage=${stage} 不应发布半成品`);
    assert.equal(store.stagingChapterCount(), 0, `stage=${stage} 暂存必须清零`);
    assert.equal(store.manifestCount(), 0, `stage=${stage} 清单必须清零`);
  }

  // 发布提交完成后再触发取消，不得回滚或删除已发布书籍
  const storeAfter = new InMemoryImportStore();
  const locksAfter = createInMemoryLockAdapter();
  const acAfter = new AbortController();
  const sourceAfter = createSyntheticSource({ numPages: 5 });
  const resAfter = await runBatchedPdfImport({
    bookId: 'published-safe',
    source: sourceAfter,
    signal: acAfter.signal,
    dbAdapter: storeAfter.toDbAdapter(),
    lockAdapter: locksAfter,
    onProgress: (_msg, detail) => {
      if (detail?.stage === 'done') acAfter.abort();
    },
  });

  assert.equal(resAfter.alreadyExisted, false);
  assert.equal(storeAfter.books.has('published-safe'), true);
  assert.ok(storeAfter.chaptersByBookId('published-safe').length >= 1);
});

/* ------------------------------------------------------------------ */
/* 3. 崩溃恢复与多标签页锁保护                                          */
/* ------------------------------------------------------------------ */

test('矩阵3：崩溃遗留暂存被 recoverStalePdfImports 清理；活跃锁占用时必须跳过绝不误清', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();

  // 已发布正式书籍（恢复过程绝不能触碰）
  store.books.set('real-book', {
    id: 'real-book',
    title: 'Real Book',
    format: 'pdf',
    chapters: [{ id: 'real-book:c0', index: 0, title: 'Ch 1' }],
    addedAt: 1,
  });
  store.chapters.set('real-book:c0', {
    id: 'real-book:c0',
    bookId: 'real-book',
    index: 0,
    title: 'Ch 1',
    paragraphs: [{ id: 'real-book:c0:0', html: '<p>Keep</p>', text: 'Keep', hash: cyrb53('Keep') }],
  });

  const seedStale = (runId: string) => {
    const stagePrefix = `${PDF_STAGE_PREFIX}${runId}`;
    const rawBookId = `${stagePrefix}:raw`;
    const readyBookId = `${stagePrefix}:ready`;
    const manifest: PdfImportManifest = {
      runId,
      bookId: 'target-book',
      stagePrefix,
      rawBookId,
      readyBookId,
      status: 'staging_raw',
      totalPages: 50,
      processedPages: 20,
      rawBatchCount: 1,
      readyChapterCount: 0,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };
    store.settings.set(`${PDF_IMPORT_MANIFEST_PREFIX}${runId}`, manifest);
    store.chapters.set(`${rawBookId}:b0`, {
      id: `${rawBookId}:b0`,
      bookId: rawBookId,
      index: 0,
      title: 'raw-0',
      paragraphs: [],
    });
  };

  seedStale('crashed-run');
  seedStale('active-run');

  // 模拟另一活跃标签页正持有 active-run 锁
  const releaseActive = locks.acquireManual(`${PDF_RUN_LOCK_PREFIX}active-run`);

  const r1 = await recoverStalePdfImports({ dbAdapter: store.toDbAdapter(), lockAdapter: locks });
  assert.equal(r1.scanned, 2);
  assert.equal(r1.cleaned, 1);
  assert.equal(r1.skippedActive, 1);
  assert.equal(r1.failed, 0);
  // active-run 的暂存完整保留
  assert.equal(store.chaptersByBookId(`${PDF_STAGE_PREFIX}active-run:raw`).length, 1);
  // 正式书毫发无损
  assert.equal(store.books.has('real-book'), true);
  assert.equal(store.chaptersByBookId('real-book').length, 1);

  // 活跃标签页释放锁后再次恢复，清理剩余残留
  releaseActive();
  const r2 = await recoverStalePdfImports({ dbAdapter: store.toDbAdapter(), lockAdapter: locks });
  assert.equal(r2.cleaned, 1);
  assert.equal(store.stagingChapterCount(), 0);
  assert.equal(store.manifestCount(), 0);
  assert.equal(store.books.has('real-book'), true);
});

/* ------------------------------------------------------------------ */
/* 4. 旧数据与并发防重保护                                              */
/* ------------------------------------------------------------------ */

test('矩阵4：同文件重复导入、同名不同文件、并发导入失败/取消不损伤已有书籍与进度', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();

  // 先导入第一本并写入阅读进度
  const s1 = createSyntheticSource({ numPages: 3, title: 'Same Title' });
  await runBatchedPdfImport({
    bookId: 'book-alpha',
    source: s1,
    dbAdapter: store.toDbAdapter(),
    lockAdapter: locks,
  });
  store.progress.set('book-alpha', {
    bookId: 'book-alpha',
    chapterIndex: 0,
    paragraphIndex: 2,
    updatedAt: 12345,
  });

  // 同文件重复导入 → 直接短路，已有数据与进度不动
  let extractCalled = false;
  const sDup = createSyntheticSource({
    numPages: 3,
    title: 'Same Title',
    onExtractPage: () => {
      extractCalled = true;
    },
  });
  const dupRes = await runBatchedPdfImport({
    bookId: 'book-alpha',
    source: sDup,
    dbAdapter: store.toDbAdapter(),
    lockAdapter: locks,
  });
  assert.equal(dupRes.alreadyExisted, true);
  assert.equal(extractCalled, false);
  assert.equal(store.progress.get('book-alpha')?.paragraphIndex, 2);

  // 同名不同 bookId → 共存
  const sOther = createSyntheticSource({ numPages: 2, title: 'Same Title' });
  const otherRes = await runBatchedPdfImport({
    bookId: 'book-beta',
    source: sOther,
    dbAdapter: store.toDbAdapter(),
    lockAdapter: locks,
  });
  assert.equal(otherRes.alreadyExisted, false);
  assert.equal(store.listBooks().length, 2);

  // 并发导入同一新 bookId：两者都竞争发布，最终只有一本书、无覆盖且无残留
  const [c1, c2] = await Promise.all([
    runBatchedPdfImport({
      bookId: 'book-concurrent',
      source: createSyntheticSource({ numPages: 12, title: 'Concurrent' }),
      dbAdapter: store.toDbAdapter(),
      lockAdapter: locks,
      budget: { maxPagesPerBatch: 5 },
    }),
    runBatchedPdfImport({
      bookId: 'book-concurrent',
      source: createSyntheticSource({ numPages: 12, title: 'Concurrent' }),
      dbAdapter: store.toDbAdapter(),
      lockAdapter: locks,
      budget: { maxPagesPerBatch: 5 },
    }),
  ]);
  assert.equal(Number(c1.alreadyExisted) + Number(c2.alreadyExisted), 1);
  assert.equal(store.books.has('book-concurrent'), true);
  assert.equal(store.stagingChapterCount(), 0);
  assert.equal(store.manifestCount(), 0);
});

/* ------------------------------------------------------------------ */
/* 5. 备份隔离验证（直接调用真实 src/core/backup.ts exportBackup）      */
/* ------------------------------------------------------------------ */

test('矩阵5：分批暂存进行中调用真实 exportBackup，导出不含任何暂存清单或未发布书籍', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();

  store.books.set('published-book', {
    id: 'published-book',
    title: 'Published Book',
    format: 'epub',
    chapters: [{ id: 'published-book:c0', index: 0, title: 'Ch 1' }],
    addedAt: 100,
  });

  const makeEmptyCursorTable = () => ({
    orderBy: () => ({
      limit: () => ({
        toArray: async () => [],
      }),
    }),
    where: () => ({
      above: () => ({
        limit: () => ({
          toArray: async () => [],
        }),
      }),
    }),
  });

  // 暂存期间通过 hook 触发真实 exportBackup
  let exportedJsonText = '';
  const origBooks = db.books;
  const origSettings = db.settings;
  const origVocab = db.vocab;
  const origProgress = db.progress;
  const origTranslations = db.translations;
  const origGlosses = db.glosses;

  Object.assign(db, {
    books: { toArray: async () => store.listBooks() },
    settings: { get: async (k: string) => (store.settings.has(k) ? { key: k, value: store.settings.get(k) } : undefined) },
    vocab: makeEmptyCursorTable(),
    progress: makeEmptyCursorTable(),
    translations: makeEmptyCursorTable(),
    glosses: makeEmptyCursorTable(),
  });

  try {
    store.hooks.onPutStaging = async (_chs, manifest) => {
      if (!exportedJsonText && manifest.status === 'staging_raw') {
        // 先让当前暂存落盘到 store 以便导出时确实存在清单与暂存数据
        store.settings.set(`${PDF_IMPORT_MANIFEST_PREFIX}${manifest.runId}`, manifest);
        const backupRes = await exportBackup({
          includeTranslations: false,
          includeGlosses: false,
        });
        exportedJsonText = await backupRes.blob.text();
      }
    };

    await runBatchedPdfImport({
      bookId: 'unpublished-staging-pdf',
      source: createSyntheticSource({ numPages: 12, title: 'In-Flight PDF' }),
      dbAdapter: store.toDbAdapter(),
      lockAdapter: locks,
      budget: { maxPagesPerBatch: 5 },
    });
  } finally {
    Object.assign(db, {
      books: origBooks,
      settings: origSettings,
      vocab: origVocab,
      progress: origProgress,
      translations: origTranslations,
      glosses: origGlosses,
    });
  }

  assert.ok(exportedJsonText.length > 0);
  const parsed = JSON.parse(exportedJsonText) as {
    data: { booksMeta: Array<{ id: string }>; settings: Record<string, unknown> };
  };
  assert.deepEqual(
    parsed.data.booksMeta.map((b) => b.id),
    ['published-book'],
  );
  assert.deepEqual(parsed.data.settings, {});
  assert.ok(!exportedJsonText.includes(PDF_IMPORT_MANIFEST_PREFIX));
  assert.ok(!exportedJsonText.includes(PDF_STAGE_PREFIX));
  assert.ok(!exportedJsonText.includes('unpublished-staging-pdf'));
});

/* ------------------------------------------------------------------ */
/* 6. 故障注入与无 Web Locks 降级                                      */
/* ------------------------------------------------------------------ */

test('矩阵6：QuotaExceededError / 写失败 / 发布失败 / 清理失败后恢复 + 无 Web Locks 安全降级', async () => {
  // 6a. QuotaExceededError
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    store.hooks.onPutStaging = () => {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    };
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'quota-fail',
          source: createSyntheticSource({ numPages: 5 }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      (err: unknown) => err instanceof PdfImportError && err.code === 'STORAGE_QUOTA_EXCEEDED',
    );
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);
  }

  // 6b. 发布事务失败 → 回滚并清理暂存
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    store.hooks.onBeforePublish = () => {
      throw new Error('Simulated IDB publish failure');
    };
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'pub-fail',
          source: createSyntheticSource({ numPages: 5 }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      /Simulated IDB publish failure/,
    );
    assert.equal(store.books.has('pub-fail'), false);
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);
  }

  // 6c. 清理失败时保留清单，随后 recoverStalePdfImports 成功清理
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    let failDelete = false;
    store.hooks.onBeforePublish = () => {
      failDelete = true;
      throw new Error('Publish abort');
    };
    store.hooks.onDeleteStaging = () => {
      if (failDelete) throw new Error('Simulated cleanup failure');
    };

    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'cleanup-retry',
          source: createSyntheticSource({ numPages: 5 }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      /Publish abort/,
    );
    assert.equal(store.manifestCount(), 1); // 清单保留供恢复

    failDelete = false;
    const rec = await recoverStalePdfImports({ dbAdapter: store.toDbAdapter(), lockAdapter: locks });
    assert.equal(rec.cleaned, 1);
    assert.equal(store.manifestCount(), 0);
    assert.equal(store.stagingChapterCount(), 0);
  }

  // 6d. 环境不支持 navigator.locks → 安全降级为有界单次内存路径（不写暂存、不使用时间戳锁）
  {
    const store = new InMemoryImportStore();
    const unsupportedLocks: PdfLockAdapter = {
      supported: false,
      async request(_n, _o, cb) {
        return cb(false);
      },
    };
    const res = await runBatchedPdfImport({
      bookId: 'no-locks-book',
      source: createSyntheticSource({ numPages: 6, title: 'No Locks Fallback' }),
      dbAdapter: store.toDbAdapter(),
      lockAdapter: unsupportedLocks,
      budget: { maxSinglePassFallbackChars: 5000 },
    });
    assert.equal(res.usedFallbackSinglePass, true);
    assert.equal(store.books.has('no-locks-book'), true);
    assert.equal(store.manifestCount(), 0);
    assert.equal(store.stagingChapterCount(), 0);

    // 降级路径依然强制执行 maxSinglePassFallbackChars 上限
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'no-locks-overflow',
          source: createSyntheticSource({
            numPages: 5,
            pageText: () => 'X'.repeat(500),
          }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: unsupportedLocks,
          budget: { maxSinglePassFallbackChars: 1000 },
        }),
      (err: unknown) => err instanceof PdfImportError && err.code === 'CHAR_BUDGET_EXCEEDED',
    );
  }
});

/* ------------------------------------------------------------------ */
/* 7. 预算拦截（arrayBuffer 前）与 2000 页大规模合成流转验证             */
/* ------------------------------------------------------------------ */

test('矩阵7：超体积在 arrayBuffer() 前拦截；2000 页合成文档分批流转并单书发布成功', async () => {
  // 7a. 超体积在调用 file.arrayBuffer() 前即拦截
  const hugeFakeFile = {
    name: 'huge.pdf',
    type: 'application/pdf',
    size: 160 * 1024 * 1024,
    arrayBuffer: async () => {
      throw new Error('BUG: arrayBuffer() should NOT be called for oversized PDF');
    },
  } as unknown as File;

  assert.throws(
    () => assertFileSizeBeforeRead(hugeFakeFile),
    (err: unknown) => err instanceof PdfImportError && err.code === 'FILE_TOO_LARGE',
  );
  await assert.rejects(
    () => parseBookFile(hugeFakeFile),
    (err: unknown) => err instanceof PdfImportError && err.code === 'FILE_TOO_LARGE',
  );

  // 7b. 无可读正文报错
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'empty-scan',
          source: createSyntheticSource({ numPages: 8, pageText: () => '' }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      (err: unknown) => err instanceof PdfImportError && err.code === 'NO_READABLE_TEXT',
    );
  }

  // 7c. 2000 页大规模合成文档（验证跨 100 批分批暂存、:raw 及时删除、切片原子发布与最终单书完整性）
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    const source2000 = createSyntheticSource({
      numPages: 2000,
      title: '2000-Page Synthetic Novel',
      pageText: (p) => `Synthetic paragraph content for page number ${p}.`,
    });

    const res = await runBatchedPdfImport({
      bookId: 'book-2000p',
      source: source2000,
      dbAdapter: store.toDbAdapter(),
      lockAdapter: locks,
      budget: {
        maxPagesPerBatch: 20,
        defaultSubSplitPages: 10,
        publishBatchChapters: 30,
      },
    });

    assert.equal(res.alreadyExisted, false);
    assert.equal(store.listBooks().length, 1);
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);

    const chapters = store.chaptersByBookId('book-2000p');
    assert.equal(chapters.length, 200); // 2000 页 / 每 10 页 1 章
    assert.equal(chapters[0].index, 0);
    assert.equal(chapters[199].index, 199);
    assert.equal(chapters[199].title, '第 1991–2000 页');
  }
});

/* ------------------------------------------------------------------ */
/* 8. 加固回归：settings 用户配置隔离 + 异常前缀清单防误删 + 友好文案   */
/* ------------------------------------------------------------------ */

test('加固回归：settings 预置 API Key / Base URL / 词表缓存，经取消、失败与崩溃恢复一条不少且内容不变', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();

  const expectedApiKey = 'sk-test-user-deepseek-key-12345';
  const expectedBaseUrl = 'https://api.deepseek.com/v1';
  const expectedWordlistCache = { version: 2, words: ['apple', 'banana'], updatedAt: 1700000000000 };

  store.settings.set('deepseekApiKey', expectedApiKey);
  store.settings.set('deepseekBaseUrl', expectedBaseUrl);
  store.settings.set('wordlistCache', expectedWordlistCache);

  const assertUserSettingsIntact = (phase: string) => {
    assert.equal(store.settings.get('deepseekApiKey'), expectedApiKey, `${phase}：deepseekApiKey 被改动`);
    assert.equal(store.settings.get('deepseekBaseUrl'), expectedBaseUrl, `${phase}：deepseekBaseUrl 被改动`);
    assert.deepEqual(
      store.settings.get('wordlistCache'),
      expectedWordlistCache,
      `${phase}：wordlistCache 被改动`,
    );
  };

  // (1) 导入中用户取消
  {
    const ac = new AbortController();
    let calls = 0;
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'settings-guard-cancel',
          source: createSyntheticSource({
            numPages: 15,
            onExtractPage: () => {
              calls++;
              if (calls === 18) ac.abort();
            },
          }),
          signal: ac.signal,
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
          budget: { maxPagesPerBatch: 5 },
        }),
      (err: unknown) =>
        err instanceof PdfImportError && err.code === 'CANCELLED' && err.message === '已取消导入',
    );
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);
    assertUserSettingsIntact('取消后');
  }

  // (2) 导入失败（模拟存储空间不足）
  {
    store.hooks.onPutStaging = () => {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    };
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'settings-guard-fail',
          source: createSyntheticSource({ numPages: 5 }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      (err: unknown) =>
        err instanceof PdfImportError &&
        err.code === 'STORAGE_QUOTA_EXCEEDED' &&
        err.message === '存储空间不足，无法导入这个 PDF',
    );
    store.hooks.onPutStaging = undefined;
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);
    assertUserSettingsIntact('失败后');
  }

  // (3) 模拟崩溃遗留暂存 + recoverStalePdfImports()
  {
    const runId = 'crashed-settings-guard';
    const stagePrefix = `${PDF_STAGE_PREFIX}${runId}`;
    const rawBookId = `${stagePrefix}:raw`;
    const readyBookId = `${stagePrefix}:ready`;
    const manifest: PdfImportManifest = {
      runId,
      bookId: 'settings-guard-crashed',
      stagePrefix,
      rawBookId,
      readyBookId,
      status: 'assembling_ready',
      totalPages: 20,
      processedPages: 10,
      rawBatchCount: 1,
      readyChapterCount: 1,
      createdAt: Date.now() - 120_000,
      updatedAt: Date.now() - 120_000,
    };
    store.settings.set(`${PDF_IMPORT_MANIFEST_PREFIX}${runId}`, manifest);
    store.chapters.set(`${rawBookId}:b0`, {
      id: `${rawBookId}:b0`,
      bookId: rawBookId,
      index: 0,
      title: 'raw-0',
      paragraphs: [],
    });
    store.chapters.set(`${readyBookId}:c0`, {
      id: `${readyBookId}:c0`,
      bookId: readyBookId,
      index: 0,
      title: 'ready-0',
      paragraphs: [],
    });

    const rec = await recoverStalePdfImports({ dbAdapter: store.toDbAdapter(), lockAdapter: locks });
    assert.equal(rec.cleaned, 1);
    assert.equal(store.stagingChapterCount(), 0);
    assert.equal(store.manifestCount(), 0);
    assertUserSettingsIntact('崩溃恢复后');
  }
});

test('加固回归：recoverStalePdfImports 遇到 rawBookId 或 readyBookId 非 __pdf_stage__: 前缀时必须跳过绝不误删', async () => {
  const store = new InMemoryImportStore();
  const locks = createInMemoryLockAdapter();

  // 预置一本真实已发布书籍，确保异常清单无法诱导删除它的章节
  store.books.set('real-book-guard', {
    id: 'real-book-guard',
    title: 'Real Book Guard',
    format: 'pdf',
    chapters: [{ id: 'real-book-guard:c0', index: 0, title: 'Ch 1' }],
    addedAt: 1,
  });
  store.chapters.set('real-book-guard:c0', {
    id: 'real-book-guard:c0',
    bookId: 'real-book-guard',
    index: 0,
    title: 'Ch 1',
    paragraphs: [{ id: 'real-book-guard:c0:0', html: '<p>Safe</p>', text: 'Safe', hash: cyrb53('Safe') }],
  });

  // 构造两条异常清单：一条 rawBookId 非法，一条 readyBookId 非法
  const badRawManifest: PdfImportManifest = {
    runId: 'bad-raw',
    bookId: 'real-book-guard',
    stagePrefix: `${PDF_STAGE_PREFIX}bad-raw`,
    rawBookId: 'real-book-guard',
    readyBookId: `${PDF_STAGE_PREFIX}bad-raw:ready`,
    status: 'staging_raw',
    totalPages: 10,
    processedPages: 5,
    rawBatchCount: 1,
    readyChapterCount: 0,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  };
  const badReadyManifest: PdfImportManifest = {
    runId: 'bad-ready',
    bookId: 'real-book-guard',
    stagePrefix: `${PDF_STAGE_PREFIX}bad-ready`,
    rawBookId: `${PDF_STAGE_PREFIX}bad-ready:raw`,
    readyBookId: 'real-book-guard',
    status: 'assembling_ready',
    totalPages: 10,
    processedPages: 10,
    rawBatchCount: 0,
    readyChapterCount: 1,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  };

  store.settings.set(`${PDF_IMPORT_MANIFEST_PREFIX}bad-raw`, badRawManifest);
  store.settings.set(`${PDF_IMPORT_MANIFEST_PREFIX}bad-ready`, badReadyManifest);

  const rec = await recoverStalePdfImports({ dbAdapter: store.toDbAdapter(), lockAdapter: locks });
  assert.equal(rec.scanned, 2);
  assert.equal(rec.cleaned, 0);
  // 真实书籍章节与清单均未被删除
  assert.equal(store.chaptersByBookId('real-book-guard').length, 1);
  assert.equal(store.settings.has(`${PDF_IMPORT_MANIFEST_PREFIX}bad-raw`), true);
  assert.equal(store.settings.has(`${PDF_IMPORT_MANIFEST_PREFIX}bad-ready`), true);
});

test('加固回归：面向用户的 PDF 错误提示采用通俗中文，不含技术术语', async () => {
  const forbiddenTerms = ['字符', '暂存', '预算'];
  const assertFriendly = (msg: string) => {
    for (const term of forbiddenTerms) {
      assert.ok(!msg.includes(term), `用户提示不应包含术语 "${term}"，实际为：${msg}`);
    }
  };

  // 文件过大
  const hugeFakeFile = {
    name: 'huge.pdf',
    type: 'application/pdf',
    size: 160 * 1024 * 1024,
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as File;
  await assert.rejects(
    () => parseBookFile(hugeFakeFile),
    (err: unknown) => {
      assert.ok(err instanceof PdfImportError);
      assert.equal(err.code, 'FILE_TOO_LARGE');
      assert.equal(err.message, '这个 PDF 文件太大，暂时无法导入');
      assertFriendly(err.message);
      return true;
    },
  );

  // 无可读正文
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'msg-empty',
          source: createSyntheticSource({ numPages: 2, pageText: () => '' }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
        }),
      (err: unknown) => {
        assert.ok(err instanceof PdfImportError);
        assert.equal(err.code, 'NO_READABLE_TEXT');
        assert.equal(err.message, '没有找到可读的文字，可能是扫描版 PDF');
        assertFriendly(err.message);
        return true;
      },
    );
  }

  // 文本超限（无锁降级路径）
  {
    const store = new InMemoryImportStore();
    const unsupportedLocks: PdfLockAdapter = {
      supported: false,
      async request(_n, _o, cb) {
        return cb(false);
      },
    };
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'msg-overflow',
          source: createSyntheticSource({ numPages: 3, pageText: () => 'A'.repeat(500) }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: unsupportedLocks,
          budget: { maxSinglePassFallbackChars: 800 },
        }),
      (err: unknown) => {
        assert.ok(err instanceof PdfImportError);
        assert.equal(err.code, 'CHAR_BUDGET_EXCEEDED');
        assert.equal(err.message, '这个 PDF 内容太多，暂时无法导入');
        assertFriendly(err.message);
        return true;
      },
    );
  }

  // 超时
  {
    const store = new InMemoryImportStore();
    const locks = createInMemoryLockAdapter();
    await assert.rejects(
      () =>
        runBatchedPdfImport({
          bookId: 'msg-timeout',
          source: createSyntheticSource({
            numPages: 5,
            onExtractPage: async () => {
              await new Promise((r) => setTimeout(r, 15));
            },
          }),
          dbAdapter: store.toDbAdapter(),
          lockAdapter: locks,
          budget: { maxTotalTimeoutMs: 10 },
        }),
      (err: unknown) => {
        assert.ok(err instanceof PdfImportError);
        assert.equal(err.code, 'TIMEOUT');
        assert.equal(err.message, '这个 PDF 处理时间太长，已停止');
        assertFriendly(err.message);
        return true;
      },
    );
  }
});
