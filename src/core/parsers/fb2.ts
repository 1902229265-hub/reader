import JSZip from 'jszip';
import type { Book, Chapter, ChapterMeta, Paragraph } from '../types';
import {
  MAX_IMAGE_BYTES,
  cyrb53,
  decodeAndCompressCover,
  escapeHtml,
  norm,
  sanitizeHtml,
  sha256Hex,
  stripBookExtension,
} from './common';
import type { ParsedBook } from './types';

/** .fb2.zip 解压后累计大小上限（防压缩炸弹） */
export const MAX_FB2_ZIP_UNCOMPRESSED_BYTES = 80 * 1024 * 1024;

const XLINK_NS = 'http://www.w3.org/1999/xlink';

interface BinaryAsset {
  mime: string;
  base64: string;
  approxBytes: number;
}

function localAll(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS('*', name));
}

function localDirectChildren(el: Element, name?: string): Element[] {
  const out: Element[] = [];
  for (const child of Array.from(el.children)) {
    if (!name || child.localName.toLowerCase() === name) {
      out.push(child);
    }
  }
  return out;
}

function getHref(el: Element): string | null {
  return (
    el.getAttributeNS(XLINK_NS, 'href') ??
    el.getAttribute('l:href') ??
    el.getAttribute('xlink:href') ??
    el.getAttribute('href')
  );
}

function normalizeXmlEncoding(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'cp1251' || lower === 'win1251') return 'windows-1251';
  if (lower === 'cp1252' || lower === 'win1252') return 'windows-1252';
  if (lower === 'gb2312') return 'gb18030';
  return lower || 'utf-8';
}

/** 先按字节识别 BOM 或 XML 声明中的 encoding，再交给 TextDecoder 解码 */
export function decodeFb2XmlBytes(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  // 只用 ASCII 读取前 512 字节以提取 XML 声明中的 encoding
  const headLen = Math.min(bytes.length, 512);
  let headAscii = '';
  for (let i = 0; i < headLen; i++) {
    headAscii += String.fromCharCode(bytes[i]);
  }
  const match = headAscii.match(/<\?xml[^>]*?\bencoding\s*=\s*["']([^"']+)["']/i);
  const encoding = match ? normalizeXmlEncoding(match[1]) : 'utf-8';

  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/** 若为 .fb2.zip，则解压提取 .fb2 字节并严格限制总解压大小防压缩炸弹 */
async function extractFb2Bytes(buffer: ArrayBuffer): Promise<Uint8Array> {
  const bytes = new Uint8Array(buffer);
  if (!isZipMagic(bytes)) return bytes;

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error('无效的 FB2 压缩包：文件已损坏');
  }

  let declaredTotal = 0;
  let fb2Entry: JSZip.JSZipObject | null = null;

  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const internal = entry as JSZip.JSZipObject & {
      _data?: { uncompressedSize?: number };
    };
    const size = internal._data?.uncompressedSize ?? 0;
    if (size > 0) declaredTotal += size;
    if (!fb2Entry && relativePath.toLowerCase().endsWith('.fb2')) {
      fb2Entry = entry;
    }
  });

  if (declaredTotal > MAX_FB2_ZIP_UNCOMPRESSED_BYTES) {
    throw new Error('FB2 压缩包解压后体积超出安全限制（最大 80MB），已拒绝导入');
  }
  if (!fb2Entry) {
    throw new Error('无效的 FB2 压缩包：未找到 .fb2 文件');
  }

  const extracted = await (fb2Entry as JSZip.JSZipObject).async('uint8array');
  if (extracted.byteLength > MAX_FB2_ZIP_UNCOMPRESSED_BYTES) {
    throw new Error('FB2 压缩包解压后体积超出安全限制（最大 80MB），已拒绝导入');
  }
  return extracted;
}

function collectBinaries(doc: Document): Map<string, BinaryAsset> {
  const map = new Map<string, BinaryAsset>();
  for (const el of localAll(doc, 'binary')) {
    const id = el.getAttribute('id')?.trim();
    if (!id) continue;
    const mime = (el.getAttribute('content-type') ?? 'image/jpeg').trim().toLowerCase();
    if (!mime.startsWith('image/')) continue;
    const base64 = (el.textContent ?? '').replace(/\s+/g, '');
    if (!base64) continue;
    const approxBytes = Math.floor((base64.length * 3) / 4);
    map.set(id, { mime, base64, approxBytes });
  }
  return map;
}

function base64ToBlob(base64: string, mime: string): Blob | null {
  try {
    const binStr = atob(base64);
    const out = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      out[i] = binStr.charCodeAt(i);
    }
    return new Blob([out], { type: mime });
  } catch {
    return null;
  }
}

async function extractCover(
  doc: Document,
  binaries: Map<string, BinaryAsset>,
): Promise<string | undefined> {
  const coverpage = localAll(doc, 'coverpage')[0];
  if (!coverpage) return undefined;
  const imgEl = localAll(coverpage, 'image')[0];
  if (!imgEl) return undefined;
  const href = getHref(imgEl)?.trim();
  if (!href) return undefined;
  const id = href.replace(/^#/, '');
  const asset = binaries.get(id);
  if (!asset || asset.approxBytes > MAX_IMAGE_BYTES) return undefined;

  const rawDataUrl = `data:${asset.mime};base64,${asset.base64}`;
  const blob = base64ToBlob(asset.base64, asset.mime);
  if (blob) {
    const compressed = await decodeAndCompressCover(blob);
    if (compressed?.dataUrl) return compressed.dataUrl;
  }
  return rawDataUrl;
}

function renderInlineNodes(node: Node, binaries: Map<string, BinaryAsset>): string {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return escapeHtml(node.textContent ?? '');
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return '';

  const el = node as Element;
  const tag = el.localName.toLowerCase();
  const inner = () =>
    Array.from(el.childNodes)
      .map((c) => renderInlineNodes(c, binaries))
      .join('');

  switch (tag) {
    case 'emphasis':
      return `<em>${inner()}</em>`;
    case 'strong':
      return `<strong>${inner()}</strong>`;
    case 'strikethrough':
      return `<s>${inner()}</s>`;
    case 'sub':
      return `<sub>${inner()}</sub>`;
    case 'sup':
      return `<sup>${inner()}</sup>`;
    case 'code':
      return `<code>${inner()}</code>`;
    case 'a': {
      // 去掉链接；脚注引用标号用 <sup> 包裹，避免被生词筛选当成普通单词
      const typeAttr = el.getAttribute('type')?.toLowerCase() ?? '';
      const href = getHref(el)?.trim() ?? '';
      const isFootnote = typeAttr === 'note' || href.startsWith('#');
      const content = inner();
      if (!content.trim()) return '';
      return isFootnote ? `<sup>${content}</sup>` : content;
    }
    case 'image': {
      const href = getHref(el)?.trim();
      if (!href) return '';
      const asset = binaries.get(href.replace(/^#/, ''));
      if (!asset || asset.approxBytes > MAX_IMAGE_BYTES) return '';
      return `<img src="data:${asset.mime};base64,${asset.base64}" alt="" />`;
    }
    case 'script':
    case 'style':
      return '';
    default:
      return inner();
  }
}

function makeParagraph(rawHtml: string, chapterId: string, index: number): Paragraph | null {
  const html = sanitizeHtml(rawHtml);
  if (!html.trim()) return null;

  // 提取纯文本
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const text = norm(doc.body?.textContent);
  const hasImg = doc.body?.querySelector('img') !== null;
  if (!text && !hasImg) return null;

  return {
    id: `${chapterId}:${index}`,
    html,
    text,
    hash: cyrb53(text || html),
  };
}

function convertBlockElement(
  el: Element,
  binaries: Map<string, BinaryAsset>,
  outHtmlBlocks: string[],
): void {
  const tag = el.localName.toLowerCase();
  switch (tag) {
    case 'empty-line':
    case 'title':
    case 'annotation':
    case 'script':
    case 'style':
      return;
    case 'p': {
      const inner = Array.from(el.childNodes)
        .map((c) => renderInlineNodes(c, binaries))
        .join('');
      if (inner.trim()) outHtmlBlocks.push(`<p>${inner}</p>`);
      return;
    }
    case 'subtitle': {
      const inner = Array.from(el.childNodes)
        .map((c) => renderInlineNodes(c, binaries))
        .join('');
      if (inner.trim()) outHtmlBlocks.push(`<h3>${inner}</h3>`);
      return;
    }
    case 'image': {
      const href = getHref(el)?.trim();
      if (!href) return;
      const asset = binaries.get(href.replace(/^#/, ''));
      if (!asset || asset.approxBytes > MAX_IMAGE_BYTES) return;
      outHtmlBlocks.push(`<p><img src="data:${asset.mime};base64,${asset.base64}" alt="" /></p>`);
      return;
    }
    case 'epigraph':
    case 'cite': {
      const parts: string[] = [];
      for (const child of Array.from(el.children)) {
        const cTag = child.localName.toLowerCase();
        if (cTag === 'p' || cTag === 'text-author' || cTag === 'subtitle') {
          const inner = Array.from(child.childNodes)
            .map((c) => renderInlineNodes(c, binaries))
            .join('');
          if (inner.trim()) parts.push(`<p>${inner}</p>`);
        } else if (cTag === 'poem') {
          convertBlockElement(child, binaries, parts);
        }
      }
      if (parts.length > 0) {
        outHtmlBlocks.push(`<blockquote>${parts.join('')}</blockquote>`);
      }
      return;
    }
    case 'poem': {
      const stanzaHtmls: string[] = [];
      for (const child of Array.from(el.children)) {
        const cTag = child.localName.toLowerCase();
        if (cTag === 'stanza') {
          const lines: string[] = [];
          for (const v of localDirectChildren(child, 'v')) {
            const inner = Array.from(v.childNodes)
              .map((c) => renderInlineNodes(c, binaries))
              .join('');
            if (inner.trim()) lines.push(inner);
          }
          if (lines.length > 0) {
            stanzaHtmls.push(`<p>${lines.join('<br />')}</p>`);
          }
        } else if (cTag === 'title' || cTag === 'subtitle' || cTag === 'text-author') {
          const t = norm(child.textContent);
          if (t) stanzaHtmls.push(`<p>${escapeHtml(t)}</p>`);
        }
      }
      if (stanzaHtmls.length > 0) {
        outHtmlBlocks.push(`<blockquote>${stanzaHtmls.join('')}</blockquote>`);
      }
      return;
    }
    default: {
      // 兜底：若未知块元素包含文本，按段落处理
      const inner = Array.from(el.childNodes)
        .map((c) => renderInlineNodes(c, binaries))
        .join('');
      if (inner.trim()) outHtmlBlocks.push(`<p>${inner}</p>`);
    }
  }
}

function extractSectionTitle(section: Element): string {
  const titleEl = localDirectChildren(section, 'title')[0];
  if (!titleEl) return '';
  const parts: string[] = [];
  for (const child of Array.from(titleEl.children)) {
    const t = norm(child.textContent);
    if (t) parts.push(t);
  }
  return parts.length > 0 ? parts.join(' ') : norm(titleEl.textContent);
}

interface RawFb2Chapter {
  title: string;
  htmlBlocks: string[];
}

function walkSection(
  section: Element,
  parentTitle: string,
  binaries: Map<string, BinaryAsset>,
  outChapters: RawFb2Chapter[],
): void {
  const ownTitle = extractSectionTitle(section);
  const fullTitle =
    parentTitle && ownTitle ? `${parentTitle} · ${ownTitle}` : ownTitle || parentTitle;

  const directBlocks: string[] = [];
  const flushDirect = (title: string) => {
    if (directBlocks.length === 0) return;
    outChapters.push({ title, htmlBlocks: [...directBlocks] });
    directBlocks.length = 0;
  };

  for (const child of Array.from(section.children)) {
    const tag = child.localName.toLowerCase();
    if (tag === 'section') {
      // 子 section 之前若存在直接正文，先单独成章
      flushDirect(fullTitle);
      walkSection(child, fullTitle, binaries, outChapters);
    } else {
      convertBlockElement(child, binaries, directBlocks);
    }
  }

  flushDirect(fullTitle);
}

function collectNotesBlocks(
  noteBodies: Element[],
  binaries: Map<string, BinaryAsset>,
): string[] {
  const blocks: string[] = [];
  for (const body of noteBodies) {
    const sections = localAll(body, 'section');
    for (const sec of sections) {
      const secTitle = extractSectionTitle(sec);
      const secBlocks: string[] = [];
      for (const child of Array.from(sec.children)) {
        if (child.localName.toLowerCase() === 'section') continue;
        convertBlockElement(child, binaries, secBlocks);
      }
      if (secTitle && secBlocks.length > 0) {
        blocks.push(`<h3>${escapeHtml(secTitle)}</h3>`);
      }
      blocks.push(...secBlocks);
    }
  }
  return blocks;
}

export async function parseFb2(file: File, preloadedBuffer?: ArrayBuffer): Promise<ParsedBook> {
  const buffer = preloadedBuffer ?? (await file.arrayBuffer());
  const bookId = (await sha256Hex(buffer)).slice(0, 32);

  const xmlBytes = await extractFb2Bytes(buffer);
  const xmlText = decodeFb2XmlBytes(xmlBytes);

  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('无效的 FB2 文件：XML 语法损坏无法解析');
  }

  const binaries = collectBinaries(doc);

  // 元数据
  const titleInfo = localAll(doc, 'title-info')[0];
  const bookTitle =
    norm(titleInfo ? localAll(titleInfo, 'book-title')[0]?.textContent : undefined) ||
    stripBookExtension(file.name) ||
    '未命名书籍';

  let author: string | undefined;
  if (titleInfo) {
    const authorEl = localDirectChildren(titleInfo, 'author')[0];
    if (authorEl) {
      const parts = [
        norm(localDirectChildren(authorEl, 'first-name')[0]?.textContent),
        norm(localDirectChildren(authorEl, 'middle-name')[0]?.textContent),
        norm(localDirectChildren(authorEl, 'last-name')[0]?.textContent),
      ].filter(Boolean);
      if (parts.length > 0) author = parts.join(' ');
    }
  }

  const cover = await extractCover(doc, binaries);

  // 区分正文 body 与 notes 脚注 body
  const allBodies = localAll(doc, 'body');
  const mainBody = allBodies.find((b) => (b.getAttribute('name') ?? '').toLowerCase() !== 'notes');
  const noteBodies = allBodies.filter(
    (b) => (b.getAttribute('name') ?? '').toLowerCase() === 'notes',
  );

  if (!mainBody) {
    throw new Error('无效的 FB2 文件：缺少正文内容');
  }

  const rawChapters: RawFb2Chapter[] = [];
  const mainDirectBlocks: string[] = [];
  for (const child of Array.from(mainBody.children)) {
    if (child.localName.toLowerCase() === 'section') {
      if (mainDirectBlocks.length > 0) {
        rawChapters.push({ title: bookTitle, htmlBlocks: [...mainDirectBlocks] });
        mainDirectBlocks.length = 0;
      }
      walkSection(child, '', binaries, rawChapters);
    } else {
      convertBlockElement(child, binaries, mainDirectBlocks);
    }
  }
  if (mainDirectBlocks.length > 0) {
    rawChapters.push({ title: bookTitle, htmlBlocks: [...mainDirectBlocks] });
  }

  // 将 name="notes" 的 body 放到最后一章「注释」
  if (noteBodies.length > 0) {
    const noteBlocks = collectNotesBlocks(noteBodies, binaries);
    if (noteBlocks.length > 0) {
      rawChapters.push({ title: '注释', htmlBlocks: noteBlocks });
    }
  }

  const chapters: Chapter[] = [];
  for (const rc of rawChapters) {
    const index = chapters.length;
    const chapterId = `${bookId}:c${index}`;
    const paragraphs: Paragraph[] = [];
    for (const rawHtml of rc.htmlBlocks) {
      const p = makeParagraph(rawHtml, chapterId, paragraphs.length);
      if (p) paragraphs.push(p);
    }
    if (paragraphs.length === 0) continue;
    chapters.push({
      id: chapterId,
      bookId,
      index,
      title: rc.title || `第 ${index + 1} 章`,
      paragraphs,
    });
  }

  if (chapters.length === 0) {
    throw new Error('这本 FB2 里没有解析到任何正文');
  }

  const metas: ChapterMeta[] = chapters.map((c) => ({
    id: c.id,
    index: c.index,
    title: c.title,
  }));

  const book: Book = {
    id: bookId,
    title: bookTitle,
    ...(author ? { author } : {}),
    ...(cover ? { cover } : {}),
    format: 'fb2',
    chapters: metas,
    addedAt: Date.now(),
  };

  return { book, chapters };
}
