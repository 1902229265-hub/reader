export type BookFormat = 'epub' | 'txt' | 'fb2' | 'rtf' | 'pdf' | 'mobi';

export interface ChapterMeta {
  id: string;
  index: number;
  title: string;
}

export interface Book {
  id: string; // 文件内容哈希
  title: string;
  author?: string;
  cover?: string; // 压缩后的封面 Data URL（可选，兼容旧记录）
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
  pos?: string;
  definition: string;
  contextSentence?: string;
  wordStartInSentence?: number;
  wordEndInSentence?: number;
  bookId?: string;
  saved?: boolean; // 只有用户主动加入生词本时为 true
  mastered: boolean;
  addedAt: number;
  updatedAt: number;
}

export interface GlossRecord {
  lemma: string; // 小写原形
  sentenceHash: string; // 所在句子的哈希
  model: string;
  targetLang: string;
  pos: string; // 词性（纯文本）
  meaning: string; // 简明中文释义（纯文本，空串表示无需注释）
  skip: boolean; // true 表示模型明确返回空 meaning，无需注释
  createdAt: number;
}

export interface SettingEntry<T = unknown> {
  key: string;
  value: T;
}
