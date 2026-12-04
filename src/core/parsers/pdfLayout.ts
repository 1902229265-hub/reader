import { isChapterHeading, splitLongParagraph } from './textToBook';
import {
  DEFAULT_PDF_IMPORT_BUDGET,
  PdfImportError,
  type PdfCrossPageCarry,
  type PdfHeaderFooterCandidate,
  type PdfHeaderFooterTemplates,
  type PdfImportBudget,
  type PdfPageLayoutOutput,
  type PdfPageParagraph,
} from './pdfImportTypes';

/* ------------------------------------------------------------------ */
/* 中间数据结构（不依赖 pdfjs-dist，便于纯函数测试）                    */
/* ------------------------------------------------------------------ */

export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hasEOL?: boolean;
}

export interface PdfPageData {
  pageNumber: number; // 1-based
  width: number;
  height: number;
  items: PdfTextItem[];
}

export interface PdfParagraphEntry {
  text: string;
  pageNumber: number; // 该段落起始页（1-based）
}

export interface PdfLayoutResult {
  entries: PdfParagraphEntry[];
  paragraphs: string[];
  suspectedTwoColumn: boolean;
  removedHeaderFooterCount: number;
}

/* ------------------------------------------------------------------ */
/* 集中管理的版面分析阈值配置（便于调参与测试）                         */
/* ------------------------------------------------------------------ */

export interface PdfLayoutConfig {
  /** 同行 y 坐标聚类容差（字号倍数）：越大越容易把轻微错位的字合并为同一行 */
  lineYClusterRatio: number;
  /** 同行 y 坐标聚类最小绝对容差（pt） */
  lineYClusterMinPt: number;
  /** 行内相邻文字项水平间距超过字号的该倍数时补空格（仅非 CJK 之间） */
  inlineSpaceGapRatio: number;
  /** 页眉 / 页脚检测区域占页面高度的比例（顶部与底部各取该比例） */
  headerFooterMarginRatio: number;
  /** 某页眉/页脚模板需至少出现在该比例的页面中才会被删除 */
  headerFooterMinPageRatio: number;
  /** 启用重复页眉/页脚过滤所需的最低总页数 */
  headerFooterMinPages: number;
  /** 行距超过中位行距的该倍数时视为开启新段落 */
  paragraphGapMultiplier: number;
  /** 当前行左缩进超过正文左边距（字号的该倍数）且上行句末有标点时视为新段落 */
  paragraphIndentRatio: number;
  /** 上一行行宽小于正文最大行宽的该比例且以句末标点结尾时视为新段落 */
  shortLineWidthRatio: number;
  /** 疑似双栏检测：单栏窄行宽度上限（占页面宽度比例） */
  twoColumnMaxLineWidthRatio: number;
  /** 疑似双栏检测：左栏起点最大横坐标（占页面宽度比例） */
  twoColumnLeftMaxXRatio: number;
  /** 疑似双栏检测：右栏起点最小横坐标（占页面宽度比例） */
  twoColumnRightMinXRatio: number;
  /** 疑似双栏检测：左右栏之间空白带最小宽度（占页面宽度比例） */
  twoColumnMinGapRatio: number;
  /** 疑似双栏检测：疑似双栏页数占总页数达到该比例时给出提示 */
  twoColumnMinPageRatio: number;
  /** 单段最大字符数，超过后按句子边界切分 */
  maxParagraphLength: number;
}

export const DEFAULT_PDF_LAYOUT_CONFIG: PdfLayoutConfig = {
  lineYClusterRatio: 0.45,
  lineYClusterMinPt: 2,
  inlineSpaceGapRatio: 0.2,
  headerFooterMarginRatio: 0.1,
  headerFooterMinPageRatio: 0.3,
  headerFooterMinPages: 4,
  paragraphGapMultiplier: 1.38,
  paragraphIndentRatio: 1.2,
  shortLineWidthRatio: 0.72,
  twoColumnMaxLineWidthRatio: 0.55,
  twoColumnLeftMaxXRatio: 0.45,
  twoColumnRightMinXRatio: 0.5,
  twoColumnMinGapRatio: 0.04,
  twoColumnMinPageRatio: 0.25,
  maxParagraphLength: 2000,
};

/* ------------------------------------------------------------------ */
/* 内部辅助                                                            */
/* ------------------------------------------------------------------ */

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
const TERMINAL_PUNCT_RE = /[。！？.!?…"”’」』）)\]：:]$/;

interface ClusteredLine {
  y: number;
  x: number;
  right: number;
  width: number;
  fontSize: number;
  text: string;
  items: PdfTextItem[];
}

function isCjkBoundary(left: string, right: string): boolean {
  const lc = left[left.length - 1] ?? '';
  const rc = right[0] ?? '';
  return CJK_CHAR_RE.test(lc) || CJK_CHAR_RE.test(rc);
}

/** 将单页的文字项按 y 坐标聚类为行，行内按 x 排序并按间距规则拼接 */
function clusterPageLines(page: PdfPageData, cfg: PdfLayoutConfig): ClusteredLine[] {
  const validItems = page.items
    .filter((it) => it.str.length > 0 && it.str.trim().length > 0)
    .map((it) => ({
      ...it,
      height: it.height > 0 ? it.height : 12,
      width: Math.max(0, it.width),
    }));

  if (validItems.length === 0) return [];

  // PDF 坐标系 y 越大越靠上，按 y 降序、同 y 按 x 升序
  validItems.sort((a, b) => b.y - a.y || a.x - b.x);

  const clusters: Array<{ ySum: number; count: number; maxFont: number; items: PdfTextItem[] }> =
    [];

  for (const item of validItems) {
    let matched: (typeof clusters)[number] | null = null;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const c = clusters[i];
      const avgY = c.ySum / c.count;
      const tol = Math.max(cfg.lineYClusterMinPt, Math.max(c.maxFont, item.height) * cfg.lineYClusterRatio);
      if (Math.abs(avgY - item.y) <= tol) {
        matched = c;
        break;
      }
      // 已按 y 降序排列，超过容差很多时无需继续回溯
      if (avgY - item.y > tol * 3) break;
    }

    if (matched) {
      matched.items.push(item);
      matched.ySum += item.y;
      matched.count++;
      if (item.height > matched.maxFont) matched.maxFont = item.height;
    } else {
      clusters.push({ ySum: item.y, count: 1, maxFont: item.height, items: [item] });
    }
  }

  // 行按平均 y 降序
  clusters.sort((a, b) => b.ySum / b.count - a.ySum / a.count);

  const lines: ClusteredLine[] = [];
  for (const c of clusters) {
    c.items.sort((a, b) => a.x - b.x);
    let text = '';
    let prev: PdfTextItem | null = null;

    for (const it of c.items) {
      const s = it.str.replace(/\s+/g, ' ');
      if (!text) {
        text = s.trimStart();
      } else if (prev) {
        const gap = it.x - (prev.x + prev.width);
        const fontSize = Math.max(prev.height, it.height);
        const needSpace =
          gap > fontSize * cfg.inlineSpaceGapRatio &&
          !text.endsWith(' ') &&
          !s.startsWith(' ') &&
          !isCjkBoundary(text, s);
        if (needSpace) {
          text += ` ${s.trimStart()}`;
        } else if (isCjkBoundary(text, s)) {
          text = text.trimEnd() + s.trimStart();
        } else {
          text += s;
        }
      }
      prev = it;
    }

    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;

    const first = c.items[0];
    const last = c.items[c.items.length - 1];
    const right = Math.max(first.x + first.width, last.x + last.width);
    lines.push({
      y: c.ySum / c.count,
      x: first.x,
      right,
      width: Math.max(0, right - first.x),
      fontSize: c.maxFont,
      text: cleaned,
      items: c.items,
    });
  }

  return lines;
}

/** 将行内数字替换为占位符 #，用于跨页页眉页脚模板比对 */
function normalizeHeaderFooterTemplate(text: string): string {
  return text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 仅匹配单独成行的页码（不误删目录页「标题 … 页码」形式的行） */
export function isStandalonePageNumber(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 24) return false;
  if (/^[-—–·|\s]*\d{1,5}[-—–·|\s]*$/.test(s)) return true;
  if (/^[-—–·|\s]*[ivxlcdm]{1,7}[-—–·|\s]*$/i.test(s)) return true;
  if (/^(?:page|p\.)\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?$/i.test(s)) return true;
  if (/^第\s*\d{1,5}\s*页(?:\s*[/／]\s*共?\s*\d{1,5}\s*页?)?$/.test(s)) return true;
  return false;
}

function isInHeaderZone(line: ClusteredLine, pageHeight: number, cfg: PdfLayoutConfig): boolean {
  return pageHeight > 0 && line.y >= pageHeight * (1 - cfg.headerFooterMarginRatio);
}

function isInFooterZone(line: ClusteredLine, pageHeight: number, cfg: PdfLayoutConfig): boolean {
  return pageHeight > 0 && line.y <= pageHeight * cfg.headerFooterMarginRatio;
}

/** 检测单页是否疑似双栏排版 */
function isPageSuspectedTwoColumn(
  lines: readonly ClusteredLine[],
  pageWidth: number,
  cfg: PdfLayoutConfig,
): boolean {
  if (pageWidth <= 0 || lines.length < 6) return false;

  const minGap = pageWidth * cfg.twoColumnMinGapRatio;
  let splitRows = 0;

  // 方式 A：同行内左右存在明显中缝空白带（左右栏基线对齐的情况）
  for (const line of lines) {
    for (let i = 0; i < line.items.length - 1; i++) {
      const a = line.items[i];
      const b = line.items[i + 1];
      const leftEnd = a.x + a.width;
      const gap = b.x - leftEnd;
      if (
        gap >= minGap &&
        leftEnd <= pageWidth * 0.54 &&
        b.x >= pageWidth * 0.46
      ) {
        splitRows++;
        break;
      }
    }
  }
  if (splitRows >= 4 && splitRows / lines.length >= 0.25) return true;

  // 方式 B：独立窄行的起点明显聚在左栏与右栏两个区间（左右栏基线错开的情况）
  const narrowLines = lines.filter((l) => l.width <= pageWidth * cfg.twoColumnMaxLineWidthRatio);
  if (narrowLines.length < 6) return false;

  const leftCol = narrowLines.filter((l) => l.x <= pageWidth * cfg.twoColumnLeftMaxXRatio);
  const rightCol = narrowLines.filter((l) => l.x >= pageWidth * cfg.twoColumnRightMinXRatio);
  if (leftCol.length < 3 || rightCol.length < 3) return false;

  const maxLeftRight = Math.max(...leftCol.map((l) => l.right));
  const minRightX = Math.min(...rightCol.map((l) => l.x));
  return minRightX - maxLeftRight >= minGap;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return sorted[idx];
}

/** 合并两行文本：英文行尾连字符接小写字母去连字符，CJK 不加空格，其余加空格 */
function mergeLineText(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  if (/[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next)) {
    return prev.slice(0, -1) + next;
  }
  if (isCjkBoundary(prev, next)) {
    return prev + next;
  }
  return `${prev} ${next}`;
}

/* ------------------------------------------------------------------ */
/* 主入口：纯函数版面分析                                               */
/* ------------------------------------------------------------------ */

export function analyzePdfPages(
  pages: readonly PdfPageData[],
  configOverrides?: Partial<PdfLayoutConfig>,
): PdfLayoutResult {
  const cfg: PdfLayoutConfig = { ...DEFAULT_PDF_LAYOUT_CONFIG, ...configOverrides };
  if (pages.length === 0) {
    return { entries: [], paragraphs: [], suspectedTwoColumn: false, removedHeaderFooterCount: 0 };
  }

  // 1. 逐页聚类成行
  const pageLinesList = pages.map((page) => ({
    page,
    lines: clusterPageLines(page, cfg),
  }));

  // 2. 统计顶部/底部 10% 区域内跨页重复出现的页眉/页脚模板
  const headerCounts = new Map<string, number>();
  const footerCounts = new Map<string, number>();

  if (pages.length >= cfg.headerFooterMinPages) {
    for (const { page, lines } of pageLinesList) {
      const seenHeader = new Set<string>();
      const seenFooter = new Set<string>();

      for (const line of lines) {
        if (isChapterHeading(line.text)) continue;
        const tpl = normalizeHeaderFooterTemplate(line.text);
        if (!tpl) continue;

        if (isInHeaderZone(line, page.height, cfg) && !seenHeader.has(tpl)) {
          seenHeader.add(tpl);
          headerCounts.set(tpl, (headerCounts.get(tpl) ?? 0) + 1);
        }
        if (isInFooterZone(line, page.height, cfg) && !seenFooter.has(tpl)) {
          seenFooter.add(tpl);
          footerCounts.set(tpl, (footerCounts.get(tpl) ?? 0) + 1);
        }
      }
    }
  }

  const minRepeatPages = Math.ceil(pages.length * cfg.headerFooterMinPageRatio);
  const repeatedHeaders = new Set<string>();
  const repeatedFooters = new Set<string>();

  for (const [tpl, count] of headerCounts) {
    if (count >= minRepeatPages) repeatedHeaders.add(tpl);
  }
  for (const [tpl, count] of footerCounts) {
    if (count >= minRepeatPages) repeatedFooters.add(tpl);
  }

  // 3. 过滤页眉、页脚与单独成行的页码，同时检测疑似双栏
  let removedHeaderFooterCount = 0;
  let twoColumnPages = 0;
  const cleanedPages: Array<{ page: PdfPageData; lines: ClusteredLine[] }> = [];

  for (const { page, lines } of pageLinesList) {
    const kept: ClusteredLine[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const inHeader = isInHeaderZone(line, page.height, cfg);
      const inFooter = isInFooterZone(line, page.height, cfg);
      const isEdgeLine = i === 0 || i === lines.length - 1;

      // 匹配章节标题的行一律不删
      if (!isChapterHeading(line.text)) {
        const tpl = normalizeHeaderFooterTemplate(line.text);
        if (inHeader && repeatedHeaders.has(tpl)) {
          removedHeaderFooterCount++;
          continue;
        }
        if (inFooter && repeatedFooters.has(tpl)) {
          removedHeaderFooterCount++;
          continue;
        }
        if ((inHeader || inFooter || isEdgeLine) && isStandalonePageNumber(line.text)) {
          removedHeaderFooterCount++;
          continue;
        }
      }

      kept.push(line);
    }

    if (isPageSuspectedTwoColumn(kept, page.width, cfg)) {
      twoColumnPages++;
    }
    cleanedPages.push({ page, lines: kept });
  }

  const nonEmptyPages = cleanedPages.filter((p) => p.lines.length > 0).length;
  const suspectedTwoColumn =
    nonEmptyPages > 0 && twoColumnPages / nonEmptyPages >= cfg.twoColumnMinPageRatio;

  // 4. 逐页合并行 → 段落，并处理跨页段落接续
  interface RawParagraph {
    text: string;
    pageNumber: number;
    endedWithTerminalPunct: boolean;
    startsWithIndent: boolean;
    isHeading: boolean;
  }

  const rawParagraphs: RawParagraph[] = [];

  for (const { page, lines } of cleanedPages) {
    if (lines.length === 0) continue;

    // 估算当前页的中位行距、正文左边距与最大行宽
    const gaps: number[] = [];
    for (let i = 1; i < lines.length; i++) {
      const g = lines[i - 1].y - lines[i].y;
      if (g > 0) gaps.push(g);
    }
    const medianFont = median(lines.map((l) => l.fontSize)) || 12;
    const medianGap = median(gaps) || medianFont * 1.3;
    const bodyLeft = quantile(
      lines.map((l) => l.x),
      0.2,
    );
    const maxLineWidth = Math.max(...lines.map((l) => l.width), 1);

    const pageParas: RawParagraph[] = [];
    let curText = '';
    let curStartIndent = false;
    let curIsHeading = false;
    let prevLine: ClusteredLine | null = null;

    const flush = () => {
      const trimmed = curText.trim();
      if (!trimmed) return;
      pageParas.push({
        text: trimmed,
        pageNumber: page.pageNumber,
        endedWithTerminalPunct: TERMINAL_PUNCT_RE.test(trimmed),
        startsWithIndent: curStartIndent,
        isHeading: curIsHeading,
      });
      curText = '';
      curStartIndent = false;
      curIsHeading = false;
    };

    for (const line of lines) {
      const lineIsHeading = isChapterHeading(line.text);
      const lineIndented = line.x - bodyLeft > line.fontSize * cfg.paragraphIndentRatio;

      if (!prevLine) {
        curText = line.text;
        curStartIndent = lineIndented;
        curIsHeading = lineIsHeading;
        prevLine = line;
        continue;
      }

      const gap = prevLine.y - line.y;
      const prevEnded = TERMINAL_PUNCT_RE.test(prevLine.text);
      const prevShort = prevLine.width < maxLineWidth * cfg.shortLineWidthRatio;

      const isNewParagraph =
        curIsHeading ||
        lineIsHeading ||
        gap > medianGap * cfg.paragraphGapMultiplier ||
        (lineIndented && prevEnded) ||
        (prevShort && prevEnded);

      if (isNewParagraph) {
        flush();
        curText = line.text;
        curStartIndent = lineIndented;
        curIsHeading = lineIsHeading;
      } else {
        curText = mergeLineText(curText, line.text);
      }

      prevLine = line;
    }
    flush();

    // 跨页接续：上一页末段没有句末标点且不是标题，本页首段无缩进且不是标题
    if (rawParagraphs.length > 0 && pageParas.length > 0) {
      const prevPara = rawParagraphs[rawParagraphs.length - 1];
      const firstPara = pageParas[0];
      if (
        !prevPara.isHeading &&
        !prevPara.endedWithTerminalPunct &&
        !firstPara.isHeading &&
        !firstPara.startsWithIndent
      ) {
        prevPara.text = mergeLineText(prevPara.text, firstPara.text);
        prevPara.endedWithTerminalPunct = firstPara.endedWithTerminalPunct;
        pageParas.shift();
      }
    }

    rawParagraphs.push(...pageParas);
  }

  // 5. 超长段落按句末边界切分（沿用 textToBook 规则）
  const entries: PdfParagraphEntry[] = [];
  for (const rp of rawParagraphs) {
    const pieces = splitLongParagraph(rp.text, cfg.maxParagraphLength);
    for (const text of pieces) {
      entries.push({ text, pageNumber: rp.pageNumber });
    }
  }

  return {
    entries,
    paragraphs: entries.map((e) => e.text),
    suspectedTwoColumn,
    removedHeaderFooterCount,
  };
}

/* ------------------------------------------------------------------ */
/* 增量版面分析接口（供分批状态机按页/小批调用，不影响旧入口行为）       */
/* ------------------------------------------------------------------ */

/**
 * 在全文范围（含首尾）均匀选取最多 maxSamples（默认 24）个页码用于轻采样页眉/页脚。
 */
export function selectHeaderFooterSamplePages(
  totalPages: number,
  maxSamples = DEFAULT_PDF_IMPORT_BUDGET.maxSamplePages,
): number[] {
  if (totalPages <= 0) return [];
  const cap = Math.max(1, Math.floor(maxSamples));
  if (totalPages <= cap) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const set = new Set<number>();
  set.add(1);
  set.add(totalPages);
  for (let i = 1; i < cap - 1; i++) {
    const p = Math.round(1 + ((totalPages - 1) * i) / (cap - 1));
    set.add(Math.min(totalPages, Math.max(1, p)));
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * 基于全文轻采样页面提取页眉/页脚候选模板：
 * - 仅检查顶部/底部 10% 区域，保留标题保护（匹配章节标题规则的行一律不作为候选）；
 * - 记录平均字号与区域位置，不确定候选宁可保留；
 * - 绝不凭采样结果提前判"无正文"。
 */
export function extractHeaderFooterTemplates(
  sampledPages: readonly PdfPageData[],
  totalPages: number,
  configOverrides?: Partial<PdfLayoutConfig>,
): PdfHeaderFooterTemplates {
  const cfg: PdfLayoutConfig = { ...DEFAULT_PDF_LAYOUT_CONFIG, ...configOverrides };
  const headers = new Map<string, PdfHeaderFooterCandidate>();
  const footers = new Map<string, PdfHeaderFooterCandidate>();

  const sampleCount = sampledPages.length;
  if (sampleCount < cfg.headerFooterMinPages) {
    return { sampledPages: sampleCount, totalPages, headers, footers };
  }

  interface Acc {
    count: number;
    fontSum: number;
    buckets: Set<number>;
  }

  const headerAcc = new Map<string, Acc>();
  const footerAcc = new Map<string, Acc>();
  const safeTotal = Math.max(totalPages, sampleCount, 1);

  for (const page of sampledPages) {
    const lines = clusterPageLines(page, cfg);
    const bodyLines = lines.filter(
      (l) => !isInHeaderZone(l, page.height, cfg) && !isInFooterZone(l, page.height, cfg),
    );
    const pageBodyFont = median(bodyLines.map((l) => l.fontSize));
    const seenHeader = new Set<string>();
    const seenFooter = new Set<string>();
    // 将全文划为首/中/尾三段，避免仅在局部出现的文本被误判为全书页眉
    const bucket = Math.min(2, Math.floor(((page.pageNumber - 1) / safeTotal) * 3));

    for (const line of lines) {
      if (isChapterHeading(line.text)) continue;
      // 页眉/页脚字号通常不大于正文主字号；字号明显偏大时视为正文/标题，不纳入候选
      if (pageBodyFont > 0 && line.fontSize > pageBodyFont * 1.05) continue;
      const tpl = normalizeHeaderFooterTemplate(line.text);
      if (!tpl) continue;

      if (isInHeaderZone(line, page.height, cfg) && !seenHeader.has(tpl)) {
        seenHeader.add(tpl);
        const cur = headerAcc.get(tpl) ?? { count: 0, fontSum: 0, buckets: new Set<number>() };
        cur.count++;
        cur.fontSum += line.fontSize;
        cur.buckets.add(bucket);
        headerAcc.set(tpl, cur);
      }
      if (isInFooterZone(line, page.height, cfg) && !seenFooter.has(tpl)) {
        seenFooter.add(tpl);
        const cur = footerAcc.get(tpl) ?? { count: 0, fontSum: 0, buckets: new Set<number>() };
        cur.count++;
        cur.fontSum += line.fontSize;
        cur.buckets.add(bucket);
        footerAcc.set(tpl, cur);
      }
    }
  }

  const minRepeat = Math.ceil(sampleCount * cfg.headerFooterMinPageRatio);
  const finalizeMap = (
    src: Map<string, Acc>,
    zone: 'header' | 'footer',
    dest: Map<string, PdfHeaderFooterCandidate>,
  ) => {
    for (const [template, acc] of src) {
      if (acc.count < minRepeat) continue;
      const sampleRatio = acc.count / sampleCount;
      // 样本充足时，要求跨至少两个区段或命中率 ≥ 45%，不确定候选宁可保留
      if (sampleCount >= 6 && acc.buckets.size < 2 && sampleRatio < 0.45) {
        continue;
      }
      dest.set(template, {
        template,
        zone,
        avgFontSize: acc.fontSum / acc.count,
        count: acc.count,
        sampleRatio,
      });
    }
  };

  finalizeMap(headerAcc, 'header', headers);
  finalizeMap(footerAcc, 'footer', footers);

  return { sampledPages: sampleCount, totalPages, headers, footers };
}

function matchesTemplateCandidate(
  line: ClusteredLine,
  candidate: PdfHeaderFooterCandidate | undefined,
): boolean {
  if (!candidate) return false;
  // 字号偏差过大时视为正文而非页眉/页脚，避免误删后半本正文
  const fontTol = Math.max(2, candidate.avgFontSize * 0.25);
  return Math.abs(line.fontSize - candidate.avgFontSize) <= fontTol;
}

export interface AnalyzePdfPageIncrementalOptions {
  templates?: PdfHeaderFooterTemplates;
  carry?: PdfCrossPageCarry | null;
  config?: Partial<PdfLayoutConfig>;
  budget?: Partial<PdfImportBudget>;
}

/**
 * 单页可增量版面分析：
 * - 单页独立计算行距、正文左边界与最大行宽；
 * - 校验单页复杂度与字符预算；
 * - 仅当 page.pageNumber === carry.lastPage + 1 时才允许跨页接续，避免跨空白页误拼。
 */
export function analyzePdfPageIncremental(
  page: PdfPageData,
  options?: AnalyzePdfPageIncrementalOptions,
): PdfPageLayoutOutput {
  const cfg: PdfLayoutConfig = { ...DEFAULT_PDF_LAYOUT_CONFIG, ...options?.config };
  const budget: PdfImportBudget = { ...DEFAULT_PDF_IMPORT_BUDGET, ...options?.budget };

  const itemCount = page.items.length;
  if (itemCount > budget.maxItemsPerPage) {
    console.error('[pdf] 单页文本项超限：', {
      pageNumber: page.pageNumber,
      itemCount,
      limit: budget.maxItemsPerPage,
    });
    throw new PdfImportError('PAGE_TOO_COMPLEX', '这个 PDF 里有页面过于复杂，无法导入', {
      pageNumber: page.pageNumber,
      itemCount,
      limit: budget.maxItemsPerPage,
    });
  }

  let rawCharCount = 0;
  for (const it of page.items) {
    rawCharCount += it.str.length;
  }
  if (rawCharCount > budget.maxCharsPerPage) {
    console.error('[pdf] 单页字符数超限：', {
      pageNumber: page.pageNumber,
      charCount: rawCharCount,
      limit: budget.maxCharsPerPage,
    });
    throw new PdfImportError('PAGE_TOO_COMPLEX', '这个 PDF 里有页面过于复杂，无法导入', {
      pageNumber: page.pageNumber,
      charCount: rawCharCount,
      limit: budget.maxCharsPerPage,
    });
  }

  const lines = clusterPageLines(page, cfg);
  if (lines.length === 0) {
    return {
      pageNumber: page.pageNumber,
      paragraphs: [],
      mergedPrevCarry: false,
      nextCarry: null,
      hasBodyText: false,
      suspectedTwoColumn: false,
      removedHeaderFooterCount: 0,
      itemCount,
      charCount: 0,
    };
  }

  const templates = options?.templates;
  let removedHeaderFooterCount = 0;
  const kept: ClusteredLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inHeader = isInHeaderZone(line, page.height, cfg);
    const inFooter = isInFooterZone(line, page.height, cfg);
    const isEdgeLine = i === 0 || i === lines.length - 1;

    if (!isChapterHeading(line.text)) {
      const tpl = normalizeHeaderFooterTemplate(line.text);
      if (inHeader && matchesTemplateCandidate(line, templates?.headers.get(tpl))) {
        removedHeaderFooterCount++;
        continue;
      }
      if (inFooter && matchesTemplateCandidate(line, templates?.footers.get(tpl))) {
        removedHeaderFooterCount++;
        continue;
      }
      if ((inHeader || inFooter || isEdgeLine) && isStandalonePageNumber(line.text)) {
        removedHeaderFooterCount++;
        continue;
      }
    }

    kept.push(line);
  }

  if (kept.length === 0) {
    return {
      pageNumber: page.pageNumber,
      paragraphs: [],
      mergedPrevCarry: false,
      nextCarry: null,
      hasBodyText: false,
      suspectedTwoColumn: false,
      removedHeaderFooterCount,
      itemCount,
      charCount: 0,
    };
  }

  const suspectedTwoColumn = isPageSuspectedTwoColumn(kept, page.width, cfg);

  // 单页独立计算行距、正文左边界与最大行宽
  const gaps: number[] = [];
  for (let i = 1; i < kept.length; i++) {
    const g = kept[i - 1].y - kept[i].y;
    if (g > 0) gaps.push(g);
  }
  const medianFont = median(kept.map((l) => l.fontSize)) || 12;
  const medianGap = median(gaps) || medianFont * 1.3;
  const bodyLeft = quantile(
    kept.map((l) => l.x),
    0.2,
  );
  const maxLineWidth = Math.max(...kept.map((l) => l.width), 1);

  const pageParas: PdfPageParagraph[] = [];
  let curText = '';
  let curStartIndent = false;
  let curIsHeading = false;
  let prevLine: ClusteredLine | null = null;

  const flush = () => {
    const trimmed = curText.trim();
    if (!trimmed) return;
    pageParas.push({
      text: trimmed,
      startPage: page.pageNumber,
      endPage: page.pageNumber,
      endedWithTerminalPunct: TERMINAL_PUNCT_RE.test(trimmed),
      startsWithIndent: curStartIndent,
      isHeading: curIsHeading,
    });
    curText = '';
    curStartIndent = false;
    curIsHeading = false;
  };

  for (const line of kept) {
    const lineIsHeading = isChapterHeading(line.text);
    const lineIndented = line.x - bodyLeft > line.fontSize * cfg.paragraphIndentRatio;

    if (!prevLine) {
      curText = line.text;
      curStartIndent = lineIndented;
      curIsHeading = lineIsHeading;
      prevLine = line;
      continue;
    }

    const gap = prevLine.y - line.y;
    const prevEnded = TERMINAL_PUNCT_RE.test(prevLine.text);
    const prevShort = prevLine.width < maxLineWidth * cfg.shortLineWidthRatio;

    const isNewParagraph =
      curIsHeading ||
      lineIsHeading ||
      gap > medianGap * cfg.paragraphGapMultiplier ||
      (lineIndented && prevEnded) ||
      (prevShort && prevEnded);

    if (isNewParagraph) {
      flush();
      curText = line.text;
      curStartIndent = lineIndented;
      curIsHeading = lineIsHeading;
    } else {
      curText = mergeLineText(curText, line.text);
    }

    prevLine = line;
  }
  flush();

  const charCount = pageParas.reduce((sum, p) => sum + p.text.length, 0);

  // 跨页衔接：仅当与上一实际正文页严格相邻（无空白页间隔）且满足衔接条件时合并
  const carry = options?.carry ?? null;
  let mergedPrevCarry = false;
  let mergedCarryText: string | undefined;
  let mergedCarryEndedWithTerminalPunct: boolean | undefined;

  if (
    carry &&
    pageParas.length > 0 &&
    page.pageNumber === carry.lastPage + 1 &&
    !carry.isHeading &&
    !carry.endedWithTerminalPunct &&
    !pageParas[0].isHeading &&
    !pageParas[0].startsWithIndent
  ) {
    const first = pageParas.shift()!;
    mergedPrevCarry = true;
    mergedCarryText = mergeLineText(carry.text, first.text);
    mergedCarryEndedWithTerminalPunct = TERMINAL_PUNCT_RE.test(mergedCarryText);
  }

  let nextCarry: PdfCrossPageCarry | null = null;
  if (pageParas.length > 0) {
    const last = pageParas[pageParas.length - 1];
    nextCarry = {
      text: last.text,
      startPage: last.startPage,
      lastPage: page.pageNumber,
      endedWithTerminalPunct: last.endedWithTerminalPunct,
      startsWithIndent: last.startsWithIndent,
      isHeading: last.isHeading,
    };
  } else if (mergedPrevCarry && carry && mergedCarryText !== undefined) {
    nextCarry = {
      text: mergedCarryText,
      startPage: carry.startPage,
      lastPage: page.pageNumber,
      endedWithTerminalPunct: Boolean(mergedCarryEndedWithTerminalPunct),
      startsWithIndent: carry.startsWithIndent,
      isHeading: carry.isHeading,
    };
  }

  return {
    pageNumber: page.pageNumber,
    paragraphs: pageParas,
    mergedPrevCarry,
    ...(mergedPrevCarry ? { mergedCarryText, mergedCarryEndedWithTerminalPunct } : {}),
    nextCarry,
    hasBodyText: pageParas.length > 0 || mergedPrevCarry,
    suspectedTwoColumn,
    removedHeaderFooterCount,
    itemCount,
    charCount,
  };
}
