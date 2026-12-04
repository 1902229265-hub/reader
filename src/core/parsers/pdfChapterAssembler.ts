import type { Chapter, ChapterMeta, Paragraph } from '../types';
import { cyrb53, escapeHtml } from './common';
import {
  DEFAULT_PDF_IMPORT_BUDGET,
  PdfImportError,
  type PdfAssemblerOptions,
  type PdfAssemblyResult,
  type PdfBatchState,
  type PdfChapterAssemblyEvent,
  type PdfChapterStrategy,
  type PdfCrossPageCarry,
  type PdfHeaderFooterTemplates,
  type PdfImportBudget,
  type PdfOutlineAnchor,
} from './pdfImportTypes';
import {
  DEFAULT_PDF_LAYOUT_CONFIG,
  analyzePdfPageIncremental,
  isStandalonePageNumber,
  type PdfLayoutConfig,
  type PdfPageData,
} from './pdfLayout';
import { splitLongParagraph } from './textToBook';

interface AssembledParagraphRecord {
  text: string;
  startPage: number;
  endPage: number;
  isHeading: boolean;
}

interface RawChapterSlice {
  title: string;
  startPage: number;
  endPage: number;
  records: AssembledParagraphRecord[];
}

function isDeterministicPageMarker(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 24) return false;
  if (/^[-—–·|\s]*\d{1,5}\s*[/／]\s*\d{1,5}[-—–·|\s]*$/.test(s)) return true;
  return isStandalonePageNumber(s);
}

/**
 * 跨批 PDF 章节组装状态机：
 * - 跨批维护未闭合段落（carry）、上一实际正文页、书签/标题事件与累计预算；
 * - 不在批次边界强行断段或断章；
 * - 支持延迟选定分章策略（书签优先 → 至少两个标题 → 每 10 页）；
 * - 对稀疏标题/超长书签区间执行确定性子切分，避免误拒合法长文档；
 * - 段落 html / text / cyrb53(text) 哈希与既有逻辑 100% 一致。
 */
export class PdfChapterAssembler {
  private readonly bookId: string;
  private readonly bookTitle: string;
  private readonly totalPages: number;
  private readonly outline: readonly PdfOutlineAnchor[];
  private readonly templates?: PdfHeaderFooterTemplates;
  private readonly layoutConfig: PdfLayoutConfig;
  private readonly budget: PdfImportBudget;
  private readonly onEvent?: (event: PdfChapterAssemblyEvent) => void;

  private readonly records: AssembledParagraphRecord[] = [];
  private carry: PdfCrossPageCarry | null = null;
  private processedPages = 0;
  private lastContentPage: number | null = null;
  private totalChars = 0;
  private totalParagraphs = 0;
  private suspectedTwoColumnPages = 0;
  private nonEmptyPages = 0;
  private removedHeaderFooterCount = 0;
  private emittedChapters = 0;
  private finalized = false;
  private resolvedStrategy: PdfChapterStrategy | null = null;

  constructor(options: PdfAssemblerOptions) {
    this.bookId = options.bookId;
    this.bookTitle = options.bookTitle;
    this.totalPages = options.totalPages;
    this.outline = options.outline ?? [];
    this.templates = options.templates;
    this.layoutConfig = { ...DEFAULT_PDF_LAYOUT_CONFIG, ...options.layoutConfig };
    this.budget = { ...DEFAULT_PDF_IMPORT_BUDGET, ...options.budget };
    this.onEvent = options.onEvent;
  }

  private emit(event: PdfChapterAssemblyEvent): void {
    this.onEvent?.(event);
  }

  /** 获取当前状态快照（用于进度监控或测试断言） */
  getState(): PdfBatchState {
    return {
      processedPages: this.processedPages,
      totalPages: this.totalPages,
      lastContentPage: this.lastContentPage,
      emittedChapters: this.emittedChapters,
      totalParagraphs: this.totalParagraphs,
      totalChars: this.totalChars,
      suspectedTwoColumnPages: this.suspectedTwoColumnPages,
      nonEmptyPages: this.nonEmptyPages,
      removedHeaderFooterCount: this.removedHeaderFooterCount,
      strategy: this.resolvedStrategy,
    };
  }

  /** 按小批喂入页面数据，可在任意页数切分批次，不影响最终段落与章节边界 */
  pushBatch(pages: readonly PdfPageData[]): void {
    if (this.finalized) {
      throw new Error('PdfChapterAssembler 已结束，不能继续推入批次');
    }
    for (const page of pages) {
      this.pushPage(page);
    }
  }

  /** 逐页增量处理 */
  pushPage(page: PdfPageData): void {
    if (this.finalized) {
      throw new Error('PdfChapterAssembler 已结束，不能继续推入页面');
    }

    const out = analyzePdfPageIncremental(page, {
      templates: this.templates,
      carry: this.carry,
      config: this.layoutConfig,
      budget: this.budget,
    });

    this.processedPages++;
    this.removedHeaderFooterCount += out.removedHeaderFooterCount;

    if (out.charCount > this.budget.maxSingleBlockChars) {
      console.error('[pdf] 单页文本块超限：', {
        pageNumber: page.pageNumber,
        charCount: out.charCount,
        limit: this.budget.maxSingleBlockChars,
      });
      throw new PdfImportError('CHAPTER_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入', {
        pageNumber: page.pageNumber,
        charCount: out.charCount,
        limit: this.budget.maxSingleBlockChars,
      });
    }

    this.totalChars += out.charCount;
    if (this.totalChars > this.budget.maxTotalChars) {
      console.error('[pdf] 累计字符超限：', {
        totalChars: this.totalChars,
        limit: this.budget.maxTotalChars,
      });
      throw new PdfImportError('CHAR_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入', {
        totalChars: this.totalChars,
        limit: this.budget.maxTotalChars,
      });
    }

    if (out.hasBodyText) {
      this.nonEmptyPages++;
      this.lastContentPage = page.pageNumber;
      if (out.suspectedTwoColumn) {
        this.suspectedTwoColumnPages++;
      }
    }

    // 若本页首段合并到了上一实际正文页的末段，更新前一条记录而不是另起新段
    if (out.mergedPrevCarry && out.mergedCarryText !== undefined && this.records.length > 0) {
      const prev = this.records[this.records.length - 1];
      prev.text = out.mergedCarryText;
      prev.endPage = page.pageNumber;
    }

    for (const para of out.paragraphs) {
      this.records.push({
        text: para.text,
        startPage: para.startPage,
        endPage: para.endPage,
        isHeading: para.isHeading,
      });
    }

    // 空白页会把 nextCarry 置为 null，确保跨空白页不会误拼
    this.carry = out.nextCarry;

    this.emit({
      type: 'page_processed',
      pageNumber: page.pageNumber,
      paragraphsOnPage: out.paragraphs.length + (out.mergedPrevCarry ? 1 : 0),
      hasBodyText: out.hasBodyText,
    });
  }

  /**
   * 结束所有批次，延迟选定分章策略、对超长区间做确定性子切分，并生成最终 Chapter 列表。
   */
  finalize(): PdfAssemblyResult {
    if (this.finalized) {
      throw new Error('PdfChapterAssembler 不能重复 finalize');
    }
    this.finalized = true;
    this.carry = null;

    const readable = this.records.filter((r) => !isDeterministicPageMarker(r.text));
    if (readable.length === 0) {
      throw new PdfImportError('NO_READABLE_TEXT', '没有找到可读的文字，可能是扫描版 PDF');
    }

    const { strategy, slices } = this.partitionIntoChapters(readable);
    this.resolvedStrategy = strategy;

    // 稀疏标题 / 巨章防误杀：对超过安全页数或字符预算的章节区间按固定页数做确定性子切分
    const boundedSlices: RawChapterSlice[] = [];
    for (const slice of slices) {
      boundedSlices.push(...this.enforceChapterBounds(slice));
    }

    const chapters: Chapter[] = [];
    let globalParaCount = 0;

    for (const slice of boundedSlices) {
      const index = chapters.length;
      const chapterId = `${this.bookId}:c${index}`;
      const paragraphs: Paragraph[] = [];

      for (const rec of slice.records) {
        const pieces = splitLongParagraph(rec.text, this.layoutConfig.maxParagraphLength);
        for (const text of pieces) {
          paragraphs.push({
            id: `${chapterId}:${paragraphs.length}`,
            html: `<p>${escapeHtml(text)}</p>`,
            text,
            hash: cyrb53(text),
          });
          globalParaCount++;
        }
      }

      if (paragraphs.length === 0) continue;

      chapters.push({
        id: chapterId,
        bookId: this.bookId,
        index,
        title: slice.title || `第 ${index + 1} 章`,
        paragraphs,
      });

      this.emittedChapters = chapters.length;
      this.emit({
        type: 'chapter_emitted',
        chapterIndex: index,
        title: chapters[index].title,
        paragraphCount: paragraphs.length,
      });
    }

    if (chapters.length === 0) {
      throw new PdfImportError('NO_READABLE_TEXT', '没有找到可读的文字，可能是扫描版 PDF');
    }

    this.totalParagraphs = globalParaCount;
    const chapterMetas: ChapterMeta[] = chapters.map((c) => ({
      id: c.id,
      index: c.index,
      title: c.title,
    }));

    const suspectedTwoColumn =
      this.nonEmptyPages > 0 &&
      this.suspectedTwoColumnPages / this.nonEmptyPages >= this.layoutConfig.twoColumnMinPageRatio;

    this.emit({
      type: 'finalized',
      strategy,
      chapterCount: chapters.length,
      totalParagraphs: globalParaCount,
      totalChars: this.totalChars,
    });

    return {
      chapters,
      chapterMetas,
      strategy,
      suspectedTwoColumn,
      removedHeaderFooterCount: this.removedHeaderFooterCount,
      totalParagraphs: globalParaCount,
      totalChars: this.totalChars,
    };
  }

  private partitionIntoChapters(readable: readonly AssembledParagraphRecord[]): {
    strategy: PdfChapterStrategy;
    slices: RawChapterSlice[];
  } {
    // 1. 书签优先
    if (this.outline.length >= 2) {
      const slices: RawChapterSlice[] = [];
      const firstStart = this.outline[0].startPage;
      const pre = readable.filter((r) => r.startPage < firstStart);
      if (pre.length > 0) {
        slices.push({
          title: this.bookTitle || '前言',
          startPage: pre[0].startPage,
          endPage: pre[pre.length - 1].endPage,
          records: pre,
        });
      }

      for (let i = 0; i < this.outline.length; i++) {
        const start = this.outline[i].startPage;
        const endExclusive =
          i + 1 < this.outline.length ? this.outline[i + 1].startPage : this.totalPages + 1;
        const matched = readable.filter(
          (r) => r.startPage >= start && r.startPage < endExclusive,
        );
        if (matched.length > 0) {
          slices.push({
            title: this.outline[i].title,
            startPage: matched[0].startPage,
            endPage: matched[matched.length - 1].endPage,
            records: matched,
          });
        }
      }

      if (slices.length > 0) {
        return { strategy: 'outline', slices };
      }
    }

    // 2. 至少两个标题
    const byHeading: RawChapterSlice[] = [];
    let currentTitle = '';
    let currentRecords: AssembledParagraphRecord[] = [];
    let headingCount = 0;

    const flushHeading = () => {
      if (currentRecords.length === 0) return;
      byHeading.push({
        title: currentTitle || `第 ${byHeading.length + 1} 章`,
        startPage: currentRecords[0].startPage,
        endPage: currentRecords[currentRecords.length - 1].endPage,
        records: currentRecords,
      });
      currentRecords = [];
    };

    for (const rec of readable) {
      if (rec.isHeading) {
        headingCount++;
        flushHeading();
        currentTitle = rec.text;
      } else {
        currentRecords.push(rec);
      }
    }
    flushHeading();

    if (headingCount >= 2 && byHeading.length >= 2) {
      return { strategy: 'heading', slices: byHeading };
    }

    // 3. 兜底：每 10 页一章
    const step = Math.max(1, this.budget.defaultSubSplitPages);
    const buckets = new Map<number, AssembledParagraphRecord[]>();
    for (const rec of readable) {
      const idx = Math.floor((rec.startPage - 1) / step);
      const list = buckets.get(idx);
      if (list) list.push(rec);
      else buckets.set(idx, [rec]);
    }

    const fixedSlices: RawChapterSlice[] = Array.from(buckets.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([bucketIdx, recs]) => {
        const startPage = bucketIdx * step + 1;
        const endPage = Math.min(this.totalPages, startPage + step - 1);
        const title = startPage === endPage ? `第 ${startPage} 页` : `第 ${startPage}–${endPage} 页`;
        return { title, startPage, endPage, records: recs };
      });

    return { strategy: 'fixed_pages', slices: fixedSlices };
  }

  /**
   * 稀疏标题防误杀：若单章页数超过 maxPagesPerChapter 或字符超过 maxChapterChars，
   * 按固定页数（及必要时的字符边界）做确定性子切分，而非整本拒绝。
   */
  private enforceChapterBounds(slice: RawChapterSlice): RawChapterSlice[] {
    const pageSpan = slice.endPage - slice.startPage + 1;
    const sliceChars = slice.records.reduce((sum, r) => sum + r.text.length, 0);

    if (pageSpan <= this.budget.maxPagesPerChapter && sliceChars <= this.budget.maxChapterChars) {
      return [slice];
    }

    const step = Math.max(1, this.budget.defaultSubSplitPages);
    const subSlices: RawChapterSlice[] = [];
    let buf: AssembledParagraphRecord[] = [];
    let bufChars = 0;
    let windowStartPage = slice.records[0]?.startPage ?? slice.startPage;

    const flushSub = () => {
      if (buf.length === 0) return;
      const pStart = buf[0].startPage;
      const pEnd = buf[buf.length - 1].endPage;
      const partIdx = subSlices.length + 1;
      subSlices.push({
        title: `${slice.title}（第 ${partIdx} 部分）`,
        startPage: pStart,
        endPage: pEnd,
        records: buf,
      });
      buf = [];
      bufChars = 0;
    };

    for (const rec of slice.records) {
      if (rec.text.length > this.budget.maxSingleBlockChars) {
        console.error('[pdf] 单块文本超限：', {
          pageNumber: rec.startPage,
          charCount: rec.text.length,
          limit: this.budget.maxSingleBlockChars,
        });
        throw new PdfImportError('CHAPTER_BUDGET_EXCEEDED', '这个 PDF 内容太多，暂时无法导入', {
          pageNumber: rec.startPage,
          charCount: rec.text.length,
          limit: this.budget.maxSingleBlockChars,
        });
      }

      const exceedsPages = rec.startPage >= windowStartPage + step;
      const exceedsChars = buf.length > 0 && bufChars + rec.text.length > this.budget.maxChapterChars;

      if (buf.length > 0 && (exceedsPages || exceedsChars)) {
        flushSub();
        windowStartPage = rec.startPage;
      }

      if (buf.length === 0) {
        windowStartPage = rec.startPage;
      }
      buf.push(rec);
      bufChars += rec.text.length;
    }
    flushSub();

    this.emit({
      type: 'subsplit_applied',
      originalTitle: slice.title,
      startPage: slice.startPage,
      endPage: slice.endPage,
      subChapterCount: subSlices.length,
    });

    return subSlices;
  }
}
