import { db } from './db';
import {
  assertFileSizeBeforeRead,
  detectBookFormat,
  FORMAT_MAX_BYTES,
  parseBookFile,
  type ImportProgressCallback,
  type PdfImportProgress,
} from './parsers';
import { sha256Hex } from './parsers/common';
import { openPdfJsSource } from './parsers/pdf';
import { PdfImportError } from './parsers/pdfImportTypes';
import { recoverStalePdfImports, runBatchedPdfImport } from './pdfImportSession';
import type { Book, Chapter } from './types';

export { recoverStalePdfImports };
export type { ImportProgressCallback, PdfImportProgress };

export interface ImportResult {
  book: Book;
  alreadyExisted: boolean;
  coverUpdated?: boolean;
  importNote?: string;
}

export interface ImportBookOptions {
  signal?: AbortSignal;
  onProgress?: ImportProgressCallback;
}

/**
 * 解析并存入本地数据库。同一本书（文件内容相同）不会重复导入。
 * - 向后兼容：第二参数既可传旧版 `(message: string) => void`，也可传 `{ signal, onProgress }`；
 * - PDF 走三阶段有界分批暂存与单一纯数据库原子发布流水（含前置体积校验、判重短路、Web Locks 保护）。
 */
export async function importBookFile(
  file: File,
  onProgressOrOptions?: ImportProgressCallback | ImportBookOptions,
): Promise<ImportResult> {
  const opts: ImportBookOptions =
    typeof onProgressOrOptions === 'function'
      ? { onProgress: onProgressOrOptions }
      : (onProgressOrOptions ?? {});
  const { signal, onProgress } = opts;

  // 在调用 file.arrayBuffer() 之前先拦截超体积文件
  assertFileSizeBeforeRead(file);
  if (signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }

  const buffer = await file.arrayBuffer();
  if (signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }
  if (buffer.byteLength === 0) {
    throw new Error('文件内容为空，无法导入');
  }

  const format = await detectBookFormat(buffer, file.name, file.type);

  if (format === 'pdf') {
    if (buffer.byteLength > FORMAT_MAX_BYTES.pdf) {
      console.error('[pdf] 文件体积超限：', {
        byteLength: buffer.byteLength,
        limit: FORMAT_MAX_BYTES.pdf,
      });
      throw new PdfImportError('FILE_TOO_LARGE', '这个 PDF 文件太大，暂时无法导入');
    }

    onProgress?.('正在校验 PDF 文件…', {
      stage: 'loading',
      percent: 1,
      message: '正在校验 PDF 文件…',
    });

    const bookId = (await sha256Hex(buffer)).slice(0, 32);
    if (signal?.aborted) {
      throw new PdfImportError('CANCELLED', '已取消导入');
    }

    // 启动 PDF.js 前先判重短路，避免重复解析大 PDF
    const existing = await db.books.get(bookId);
    if (existing) {
      return { book: existing, alreadyExisted: true, coverUpdated: false };
    }

    onProgress?.('正在加载 PDF…', {
      stage: 'loading',
      percent: 2,
      message: '正在加载 PDF…',
    });

    const source = await openPdfJsSource(buffer, file.name, { signal });
    try {
      const res = await runBatchedPdfImport({
        bookId,
        source,
        signal,
        onProgress,
      });
      return {
        book: res.book,
        alreadyExisted: res.alreadyExisted,
        coverUpdated: res.coverUpdated,
        ...(res.importNote ? { importNote: res.importNote } : {}),
      };
    } finally {
      await source.destroy();
    }
  }

  // 非 PDF 格式（EPUB / TXT / FB2 / RTF）保持 100% 既有路径
  const parsed = await parseBookFile(file, { signal, onProgress });

  const existing = await db.books.get(parsed.book.id);
  if (existing) {
    // 重新导入同一本书时，若解析到了封面则更新 cover（保留原有章节与阅读进度）
    if (parsed.book.cover && existing.cover !== parsed.book.cover) {
      await db.books.update(existing.id, { cover: parsed.book.cover });
      return {
        book: { ...existing, cover: parsed.book.cover },
        alreadyExisted: true,
        coverUpdated: true,
      };
    }
    return { book: existing, alreadyExisted: true, coverUpdated: false };
  }

  await db.transaction('rw', db.books, db.chapters, async () => {
    await db.books.add(parsed.book);
    await db.chapters.bulkAdd(parsed.chapters);
  });
  return {
    book: parsed.book,
    alreadyExisted: false,
    ...(parsed.importNote ? { importNote: parsed.importNote } : {}),
  };
}

/** 书架：最近导入的在前 */
export function listBooks(): Promise<Book[]> {
  return db.books.orderBy('addedAt').reverse().toArray();
}

/** 按需读取单章（连续滚动阅读时，一次只读需要的几章） */
export function getChapter(bookId: string, index: number): Promise<Chapter | undefined> {
  return db.chapters.where('[bookId+index]').equals([bookId, index]).first();
}

/** 删除一本书及其章节、阅读进度 */
export async function deleteBook(bookId: string): Promise<void> {
  await db.transaction('rw', db.books, db.chapters, db.progress, async () => {
    await db.books.delete(bookId);
    await db.chapters.where('bookId').equals(bookId).delete();
    await db.progress.delete(bookId);
  });
}
