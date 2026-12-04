import { db } from './db';
import { parseBookFile } from './parsers';
import type { Book, Chapter } from './types';

export interface ImportResult {
  book: Book;
  alreadyExisted: boolean;
  coverUpdated?: boolean;
  importNote?: string;
}

/** 解析并存入本地数据库。同一本书（文件内容相同）不会重复导入 */
export async function importBookFile(
  file: File,
  onProgress?: (message: string) => void,
): Promise<ImportResult> {
  const parsed = await parseBookFile(file, onProgress);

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
