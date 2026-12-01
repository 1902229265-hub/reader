import type { Book, Chapter } from '../types';

/** 所有格式的解析器统一返回这个结构 */
export interface ParsedBook {
  book: Book;
  chapters: Chapter[];
}
