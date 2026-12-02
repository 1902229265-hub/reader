import { findUnknownWords, type UnknownWord, type VocabLevel } from './annotate';
import { extractWordContexts, type GlossResult, type WordContext } from './glossary';
import type { WordlistData } from './wordlist';

export const MAX_ANNOTATIONS_PER_PARAGRAPH = 8;

const SKIP_SUBTREE_TAGS = new Set([
  'CODE',
  'PRE',
  'A',
  'RUBY',
  'RT',
  'RP',
  'SCRIPT',
  'STYLE',
]);

const BLOCK_BOUNDARY_TAGS = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'UL',
  'OL',
  'DL',
  'DT',
  'DD',
  'BLOCKQUOTE',
  'FIGCAPTION',
  'FIGURE',
  'SECTION',
  'ARTICLE',
  'ASIDE',
  'HEADER',
  'FOOTER',
  'TR',
  'TD',
  'TH',
]);

export interface TextNodeSpan {
  node: Text;
  start: number;
  end: number;
}

export interface ExtractedDomText {
  doc: Document;
  fullText: string;
  nodeSpans: TextNodeSpan[];
}

export interface AnnotateTarget extends WordContext {
  spanIndex: number;
  localStart: number;
  localEnd: number;
}

export interface AnnotatedWordInfo {
  lemma: string;
  surface: string;
  pos: string;
  meaning: string;
  sentence: string;
  wordStartInSentence: number;
  wordEndInSentence: number;
}

export interface AnnotatedParagraphResult {
  html: string;
  words: Map<string, AnnotatedWordInfo>;
}

/**
 * 将已清洗的段落 HTML 解析为内存 DOM，遍历有效文本节点拼出 fullText 并记录各文本节点偏移：
 * - 跳过 <code>、<pre>、<a>、<ruby> 等子树
 * - 在 <br> 与块级元素边界插入 '\n' 分隔，防止相邻单词粘连
 */
export function extractDomText(html: string): ExtractedDomText {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const parts: string[] = [];
  const nodeSpans: TextNodeSpan[] = [];
  let cursor = 0;

  const endsWithWhitespace = (): boolean => {
    if (parts.length === 0) return true;
    const last = parts[parts.length - 1];
    return last.length === 0 || /\s$/.test(last);
  };

  const pushSeparator = () => {
    if (!endsWithWhitespace()) {
      parts.push('\n');
      cursor += 1;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? '';
      if (value.length > 0) {
        const start = cursor;
        const end = start + value.length;
        nodeSpans.push({ node: node as Text, start, end });
        parts.push(value);
        cursor = end;
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as Element;
    const tag = el.tagName.toUpperCase();

    if (SKIP_SUBTREE_TAGS.has(tag)) return;

    if (tag === 'BR') {
      pushSeparator();
      return;
    }

    const isBlock = BLOCK_BOUNDARY_TAGS.has(tag);
    if (isBlock) pushSeparator();

    for (let child = el.firstChild; child !== null; child = child.nextSibling) {
      walk(child);
    }

    if (isBlock) pushSeparator();
  };

  for (let child = doc.body.firstChild; child !== null; child = child.nextSibling) {
    walk(child);
  }

  return {
    doc,
    fullText: parts.join(''),
    nodeSpans,
  };
}

function findContainingSpanIndex(
  nodeSpans: TextNodeSpan[],
  start: number,
  end: number,
): number {
  // nodeSpans 按 start 单调递增，二分查找定位
  let lo = 0;
  let hi = nodeSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = nodeSpans[mid];
    if (start < span.start) {
      hi = mid - 1;
    } else if (start >= span.end) {
      lo = mid + 1;
    } else {
      // start 落在该 span 内，仅当 end 也完全落在同一 span 内时才采纳（跨节点词直接跳过）
      return end <= span.end ? mid : -1;
    }
  }
  return -1;
}

/**
 * 从解析后的内存 DOM 中筛出本段需要标注的生词：
 * - 跨多个文本节点的词跳过
 * - 同段同一个 lemma 只标注第一次有效出现
 * - 最多取前 maxWords 个（默认 8）
 */
export function extractParagraphTargets(
  parsed: ExtractedDomText,
  level: VocabLevel,
  knownWords: ReadonlySet<string>,
  wordlist: WordlistData,
  customFreqThreshold = 5000,
  maxWords = MAX_ANNOTATIONS_PER_PARAGRAPH,
): AnnotateTarget[] {
  if (!parsed.fullText || parsed.nodeSpans.length === 0) return [];

  const unknowns = findUnknownWords(
    parsed.fullText,
    level,
    knownWords,
    wordlist,
    customFreqThreshold,
  );
  if (unknowns.length === 0) return [];

  const seenLemmas = new Set<string>();
  const validWords: UnknownWord[] = [];
  const spanInfos: Array<{ spanIndex: number; localStart: number; localEnd: number }> = [];

  for (const w of unknowns) {
    if (seenLemmas.has(w.lemma)) continue;
    const spanIndex = findContainingSpanIndex(parsed.nodeSpans, w.start, w.end);
    if (spanIndex === -1) continue; // 跨多个文本节点的词跳过

    const span = parsed.nodeSpans[spanIndex];
    seenLemmas.add(w.lemma);
    validWords.push(w);
    spanInfos.push({
      spanIndex,
      localStart: w.start - span.start,
      localEnd: w.end - span.start,
    });

    if (validWords.length >= maxWords) break;
  }

  if (validWords.length === 0) return [];

  const contexts = extractWordContexts(parsed.fullText, validWords);
  return contexts.map((ctx, i) => ({
    ...ctx,
    spanIndex: spanInfos[i].spanIndex,
    localStart: spanInfos[i].localStart,
    localEnd: spanInfos[i].localEnd,
  }));
}

/**
 * 将释义结果写入内存 DOM 文本节点，包裹 <ruby class="vocab-ruby" data-lemma="...">word<rt class="vocab-rt">释义</rt></ruby>，
 * 返回带标注的 HTML 字符串及按 lemma 索引的词详情表。若无任何有效释义，返回 null。
 * 释义严格通过 textContent 纯文本写入，自动转义，绝不当 HTML 解析。
 */
export function buildAnnotatedHtml(
  parsed: ExtractedDomText,
  targets: AnnotateTarget[],
  glosses: Array<Pick<GlossResult, 'pos' | 'meaning' | 'skip'> | null | undefined>,
): AnnotatedParagraphResult | null {
  if (targets.length === 0) return null;

  const bySpan = new Map<number, Array<{ target: AnnotateTarget; meaning: string }>>();
  const words = new Map<string, AnnotatedWordInfo>();

  for (let i = 0; i < targets.length; i++) {
    const g = glosses[i];
    if (!g || g.skip) continue;
    const meaning = g.meaning.trim();
    if (!meaning) continue;

    const target = targets[i];
    let list = bySpan.get(target.spanIndex);
    if (!list) {
      list = [];
      bySpan.set(target.spanIndex, list);
    }
    list.push({ target, meaning });
    words.set(target.lemma, {
      lemma: target.lemma,
      surface: target.surface,
      pos: g.pos.trim(),
      meaning,
      sentence: target.sentence,
      wordStartInSentence: target.wordStartInSentence,
      wordEndInSentence: target.wordEndInSentence,
    });
  }

  if (bySpan.size === 0) return null;

  const { doc, nodeSpans } = parsed;

  for (const [spanIndex, items] of bySpan.entries()) {
    const span = nodeSpans[spanIndex];
    const textNode = span.node;
    const parent = textNode.parentNode;
    if (!parent) continue;

    const rawText = textNode.nodeValue ?? '';
    items.sort((a, b) => a.target.localStart - b.target.localStart);

    const frag = doc.createDocumentFragment();
    let pos = 0;

    for (const { target, meaning } of items) {
      if (target.localStart < pos || target.localEnd > rawText.length) continue;

      if (target.localStart > pos) {
        frag.appendChild(doc.createTextNode(rawText.slice(pos, target.localStart)));
      }

      const ruby = doc.createElement('ruby');
      ruby.className = 'vocab-ruby';
      ruby.setAttribute('data-lemma', target.lemma);
      ruby.appendChild(doc.createTextNode(rawText.slice(target.localStart, target.localEnd)));

      const rt = doc.createElement('rt');
      rt.className = 'vocab-rt';
      rt.textContent = meaning;
      ruby.appendChild(rt);

      frag.appendChild(ruby);
      pos = target.localEnd;
    }

    if (pos < rawText.length) {
      frag.appendChild(doc.createTextNode(rawText.slice(pos)));
    }

    parent.replaceChild(frag, textNode);
  }

  return {
    html: doc.body.innerHTML,
    words,
  };
}
