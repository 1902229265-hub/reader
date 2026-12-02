import Dexie, { type EntityTable, type Table } from 'dexie';
import type {
  Book,
  Chapter,
  GlossRecord,
  Progress,
  SettingEntry,
  TranslationRecord,
  VocabEntry,
} from './types';

export class ReaderDB extends Dexie {
  books!: EntityTable<Book, 'id'>;
  chapters!: EntityTable<Chapter, 'id'>;
  progress!: EntityTable<Progress, 'bookId'>;
  translations!: Table<TranslationRecord, [string, string, string]>;
  vocab!: EntityTable<VocabEntry, 'word'>;
  settings!: EntityTable<SettingEntry, 'key'>;
  glosses!: Table<GlossRecord, [string, string, string, string]>;

  constructor() {
    super('bilingual-reader-db');

    this.version(1).stores({
      books: 'id, addedAt',
      chapters: 'id, bookId, [bookId+index]',
      progress: 'bookId, updatedAt',
      translations: '[paragraphHash+targetLang+model], paragraphHash',
      vocab: 'word, mastered, addedAt',
      settings: 'key',
    });

    this.version(2).stores({
      books: 'id, addedAt',
      chapters: 'id, bookId, [bookId+index]',
      progress: 'bookId, updatedAt',
      translations: '[paragraphHash+targetLang+model], paragraphHash',
      vocab: 'word, mastered, addedAt',
      settings: 'key',
      glosses: '[lemma+sentenceHash+model+targetLang], lemma',
    });
  }
}

export const db = new ReaderDB();

export async function getSetting<T>(key: string): Promise<T | undefined> {
  const entry = await db.settings.get(key);
  return entry?.value as T | undefined;
}

export async function setSetting<T>(key: string, value: T): Promise<void> {
  await db.settings.put({ key, value });
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
