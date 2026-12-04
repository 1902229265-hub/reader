import type { Chapter, ChapterMeta } from '../types';
import type { PdfLayoutConfig } from './pdfLayout';

/* ------------------------------------------------------------------ */
/* 显式错误类型与错误码                                                 */
/* ------------------------------------------------------------------ */

export type PdfImportErrorCode =
  | 'FILE_TOO_LARGE'
  | 'CHAR_BUDGET_EXCEEDED'
  | 'PAGE_TOO_COMPLEX'
  | 'CHAPTER_BUDGET_EXCEEDED'
  | 'TIMEOUT'
  | 'STORAGE_QUOTA_EXCEEDED'
  | 'CANCELLED'
  | 'NO_READABLE_TEXT';

export class PdfImportError extends Error {
  readonly code: PdfImportErrorCode;
  readonly details?: Record<string, number | string>;

  constructor(
    code: PdfImportErrorCode,
    message: string,
    details?: Record<string, number | string>,
  ) {
    super(message);
    this.name = 'PdfImportError';
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 预算契约                                                            */
/* ------------------------------------------------------------------ */

export interface PdfImportBudget {
  /** 单文件体积上限（字节） */
  maxFileBytes: number;
  /** 整本书累计提取字符预算上限 */
  maxTotalChars: number;
  /** 单页最大文本项数（防止复杂矢量/表单页卡死） */
  maxItemsPerPage: number;
  /** 单页最大字符数 */
  maxCharsPerPage: number;
  /** 单个书签/标题区间触发确定性子切分的页数阈值 */
  maxPagesPerChapter: number;
  /** 单个书签/标题区间触发确定性子切分的字符预算阈值 */
  maxChapterChars: number;
  /** 单个不可再分块（单页/单段）的硬字符上限 */
  maxSingleBlockChars: number;
  /** 无目录兜底与超长章节子切分的固定页数 */
  defaultSubSplitPages: number;
  /** 页眉/页脚轻采样最多抽样页数 */
  maxSamplePages: number;
}

export const DEFAULT_PDF_IMPORT_BUDGET: PdfImportBudget = {
  maxFileBytes: 150 * 1024 * 1024,
  maxTotalChars: 15_000_000,
  maxItemsPerPage: 20_000,
  maxCharsPerPage: 100_000,
  maxPagesPerChapter: 80,
  maxChapterChars: 300_000,
  maxSingleBlockChars: 100_000,
  defaultSubSplitPages: 10,
  maxSamplePages: 24,
};

/* ------------------------------------------------------------------ */
/* 页眉/页脚采样模板                                                    */
/* ------------------------------------------------------------------ */

export type PdfMarginZone = 'header' | 'footer';

export interface PdfHeaderFooterCandidate {
  template: string;
  zone: PdfMarginZone;
  avgFontSize: number;
  count: number;
  sampleRatio: number;
}

export interface PdfHeaderFooterTemplates {
  sampledPages: number;
  totalPages: number;
  headers: ReadonlyMap<string, PdfHeaderFooterCandidate>;
  footers: ReadonlyMap<string, PdfHeaderFooterCandidate>;
}

/* ------------------------------------------------------------------ */
/* 可增量页级排版与跨页衔接状态                                         */
/* ------------------------------------------------------------------ */

export interface PdfCrossPageCarry {
  text: string;
  startPage: number;
  /** 实际产出该段落尾行的页码（用于判断是否连续页，跨空白页不拼接） */
  lastPage: number;
  endedWithTerminalPunct: boolean;
  startsWithIndent: boolean;
  isHeading: boolean;
}

export interface PdfPageParagraph {
  text: string;
  startPage: number;
  endPage: number;
  endedWithTerminalPunct: boolean;
  startsWithIndent: boolean;
  isHeading: boolean;
}

export interface PdfPageLayoutOutput {
  pageNumber: number;
  /** 本页产生的新段落（若 carry 与首段合并，则该首段通过 mergedCarry* 返回，不重复出现在此数组） */
  paragraphs: PdfPageParagraph[];
  /** 是否将上一实际正文页的 carry 合并进了本页首段 */
  mergedPrevCarry: boolean;
  mergedCarryText?: string;
  mergedCarryEndedWithTerminalPunct?: boolean;
  /** 本页结束后可供下一连续页衔接的尾部上下文（空白页为 null） */
  nextCarry: PdfCrossPageCarry | null;
  hasBodyText: boolean;
  suspectedTwoColumn: boolean;
  removedHeaderFooterCount: number;
  itemCount: number;
  charCount: number;
}

/* ------------------------------------------------------------------ */
/* 章节组装状态机契约                                                   */
/* ------------------------------------------------------------------ */

export interface PdfOutlineAnchor {
  title: string;
  startPage: number; // 1-based
}

export type PdfChapterStrategy = 'outline' | 'heading' | 'fixed_pages';

export interface PdfBatchState {
  processedPages: number;
  totalPages: number;
  lastContentPage: number | null;
  emittedChapters: number;
  totalParagraphs: number;
  totalChars: number;
  suspectedTwoColumnPages: number;
  nonEmptyPages: number;
  removedHeaderFooterCount: number;
  strategy: PdfChapterStrategy | null;
}

export type PdfChapterAssemblyEvent =
  | {
      type: 'page_processed';
      pageNumber: number;
      paragraphsOnPage: number;
      hasBodyText: boolean;
    }
  | {
      type: 'subsplit_applied';
      originalTitle: string;
      startPage: number;
      endPage: number;
      subChapterCount: number;
    }
  | {
      type: 'chapter_emitted';
      chapterIndex: number;
      title: string;
      paragraphCount: number;
    }
  | {
      type: 'finalized';
      strategy: PdfChapterStrategy;
      chapterCount: number;
      totalParagraphs: number;
      totalChars: number;
    };

export interface PdfAssemblerOptions {
  bookId: string;
  bookTitle: string;
  totalPages: number;
  outline?: readonly PdfOutlineAnchor[];
  templates?: PdfHeaderFooterTemplates;
  layoutConfig?: Partial<PdfLayoutConfig>;
  budget?: Partial<PdfImportBudget>;
  onEvent?: (event: PdfChapterAssemblyEvent) => void;
}

export interface PdfAssemblyResult {
  chapters: Chapter[];
  chapterMetas: ChapterMeta[];
  strategy: PdfChapterStrategy;
  suspectedTwoColumn: boolean;
  removedHeaderFooterCount: number;
  totalParagraphs: number;
  totalChars: number;
}
