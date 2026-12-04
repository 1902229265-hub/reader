import type { Book, Chapter } from '../types';

/** 所有格式的解析器统一返回这个结构 */
export interface ParsedBook {
  book: Book;
  chapters: Chapter[];
  /** 可选的导入附加说明（例如 TXT 自动识别到的编码） */
  importNote?: string;
}
