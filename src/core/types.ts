export type BookFormat = 'epub' | 'txt' | 'html' | 'docx';

export interface ChapterMeta {
  id: string;
  index: number;
  title: string;
}

export interface Book {
  id: string; // 文件内容哈希
  title: string;
  author?: string;
  format: BookFormat;
  chapters: ChapterMeta[]; // 目录，不含正文
  addedAt: number;
}

export interface Paragraph {
  id: string; // `${chapterId}:${序号}`
  html: string; // 已清洗的 HTML
  text: string; // 纯文本，用于翻译和分词
  hash: string; // text 的哈希，用作翻译缓存键
}

export interface Chapter extends ChapterMeta {
  bookId: string;
  paragraphs: Paragraph[]; // 正文按需加载，不要一次读入整本书
}

export interface Progress {
  bookId: string;
  chapterIndex: number;
  paragraphIndex: number;
  updatedAt: number;
}

export interface TranslationRecord {
  paragraphHash: string;
  targetLang: string;
  model: string;
  text: string;
  createdAt: number;
}

export interface VocabEntry {
  word: string; // 规范化词形（小写），主键
  lemma?: string;
  definition: string;
  contextSentence?: string;
  bookId?: string;
  mastered: boolean;
  addedAt: number;
  updatedAt: number;
}

export interface SettingEntry<T = unknown> {
  key: string;
  value: T;
}
