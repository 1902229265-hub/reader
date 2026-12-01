import JSZip from 'jszip';
import DOMPurify from 'dompurify';
import type { Book, Chapter, ChapterMeta, Paragraph } from '../types';
import type { ParsedBook } from './types';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 单张图片超过这个大小就丢弃（图片会以 data URI 形式内嵌，避免撑爆内存） */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** 整体当作一个段落、不再往里拆的元素 */
const ATOMIC_TAGS = new Set(['table', 'pre', 'figure', 'ul', 'ol', 'dl']);

/** 只是容器：里面还有块级元素时，往里递归拆分 */
const CONTAINER_TAGS = new Set([
  'div',
  'section',
  'article',
  'aside',
  'blockquote',
  'header',
  'footer',
  'main',
]);

/** 直接忽略的元素 */
const SKIP_TAGS = new Set(['script', 'style', 'nav', 'svg', 'hr', 'br', 'head', 'link', 'meta']);

/** 用来判断一个容器里是否还有块级子元素 */
const BLOCK_SELECTOR =
  'p,h1,h2,h3,h4,h5,h6,div,section,article,aside,blockquote,ul,ol,dl,table,pre,figure';

const ALLOWED_TAGS = [
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'div', 'span', 'section',
  'article', 'aside', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody',
  'tfoot', 'tr', 'th', 'td', 'caption', 'pre', 'code', 'figure', 'figcaption', 'img',
  'a', 'em', 'strong', 'b', 'i', 'u', 's', 'sub', 'sup', 'small', 'br', 'ruby', 'rt',
  'rp', 'cite', 'q', 'abbr', 'mark', 'del', 'ins',
];
const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'colspan', 'rowspan'];

// 外部链接一律新窗口打开，避免点击后离开阅读器
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.hasAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 同步的 53 位哈希（cyrb53），用作段落缓存键 */
function cyrb53(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 把 href 按所在文件的路径解析成 zip 内的绝对路径（去掉 #锚点 和 ?查询） */
function resolvePath(basePath: string, href: string): string {
  const clean = safeDecode((href.split('#')[0] ?? '').split('?')[0] ?? '');
  const baseDir = basePath.includes('/') ? basePath.slice(0, basePath.lastIndexOf('/') + 1) : '';
  const raw = clean.startsWith('/') ? clean.slice(1) : baseDir + clean;
  const out: string[] = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

type Lookup = (path: string) => JSZip.JSZipObject | undefined;

/** zip 内文件查找：先精确匹配，再忽略大小写匹配 */
function createLookup(zip: JSZip): Lookup {
  const exact = new Map<string, JSZip.JSZipObject>();
  const lower = new Map<string, JSZip.JSZipObject>();
  zip.forEach((relativePath, file) => {
    if (file.dir) return;
    exact.set(relativePath, file);
    lower.set(relativePath.toLowerCase(), file);
  });
  return (path) => exact.get(path) ?? lower.get(path.toLowerCase());
}

async function readText(lookup: Lookup, path: string): Promise<string | null> {
  const entry = lookup(path);
  return entry ? entry.async('string') : null;
}

function parseXml(text: string, what: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error(`无效的 EPUB：${what} 无法解析`);
  }
  return doc;
}

/** 忽略命名空间前缀，按本地名查找元素（opf / ncx 里常带 dc: 等前缀） */
function local(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS('*', name));
}

/* ------------------------------------------------------------------ */
/* OPF / 目录                                                          */
/* ------------------------------------------------------------------ */

interface ManifestItem {
  href: string;
  mediaType: string;
  properties: string;
}

async function readToc(
  lookup: Lookup,
  opf: Document,
  manifest: Map<string, ManifestItem>,
  opfPath: string,
): Promise<Map<string, string>> {
  const toc = new Map<string, string>();

  // 优先：EPUB3 的 nav 文档
  for (const item of manifest.values()) {
    if (!item.properties.split(/\s+/).includes('nav')) continue;
    const navPath = resolvePath(opfPath, item.href);
    const text = await readText(lookup, navPath);
    if (!text) continue;
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const nav = doc.querySelector('nav[epub\\:type~="toc"]') ?? doc.querySelector('nav');
    if (!nav) continue;
    for (const a of Array.from(nav.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href');
      const label = norm(a.textContent);
      if (!href || !label) continue;
      const path = resolvePath(navPath, href);
      if (!toc.has(path)) toc.set(path, label);
    }
    if (toc.size > 0) return toc;
  }

  // 其次：EPUB2 的 toc.ncx
  const ncxId = local(opf, 'spine')[0]?.getAttribute('toc');
  const ncxItem = ncxId ? manifest.get(ncxId) : undefined;
  if (ncxItem) {
    const ncxPath = resolvePath(opfPath, ncxItem.href);
    const text = await readText(lookup, ncxPath);
    if (text) {
      const ncx = parseXml(text, 'toc.ncx');
      for (const point of local(ncx, 'navPoint')) {
        const label = norm(local(point, 'text')[0]?.textContent);
        const src = local(point, 'content')[0]?.getAttribute('src');
        if (!label || !src) continue;
        const path = resolvePath(ncxPath, src);
        if (!toc.has(path)) toc.set(path, label);
      }
    }
  }
  return toc;
}

/* ------------------------------------------------------------------ */
/* 章节正文 → 段落                                                     */
/* ------------------------------------------------------------------ */

/** 把章节里的图片读出来内嵌成 data URI；读不到或太大的直接移除 */
async function inlineImages(body: Element, chapterPath: string, lookup: Lookup): Promise<void> {
  for (const img of Array.from(body.querySelectorAll('img'))) {
    const src = img.getAttribute('src');
    if (!src) {
      img.remove();
      continue;
    }
    if (src.startsWith('data:')) continue;

    const imgPath = resolvePath(chapterPath, src);
    const entry = lookup(imgPath);
    const mime = IMAGE_MIME[imgPath.split('.').pop()?.toLowerCase() ?? ''];
    if (!entry || !mime) {
      img.remove();
      continue;
    }
    const b64 = await entry.async('base64');
    if ((b64.length * 3) / 4 > MAX_IMAGE_BYTES) {
      img.remove();
      continue;
    }
    img.setAttribute('src', `data:${mime};base64,${b64}`);
    img.removeAttribute('srcset');
  }
}

/** 把 body 拆成"叶子块"：每个叶子块就是一个段落 */
function collectBlocks(root: Element, out: Element[]): void {
  for (const child of Array.from(root.children)) {
    const tag = child.localName.toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    if (ATOMIC_TAGS.has(tag)) {
      out.push(child);
      continue;
    }
    if (CONTAINER_TAGS.has(tag) && child.querySelector(BLOCK_SELECTOR)) {
      collectBlocks(child, out);
      continue;
    }
    out.push(child);
  }
}

function toParagraph(el: Element, chapterId: string, index: number): Paragraph | null {
  const text = norm(el.textContent);
  const hasImg = el.localName.toLowerCase() === 'img' || el.querySelector('img') !== null;
  if (!text && !hasImg) return null;

  // 书内跳转链接在阅读器里没有意义：去掉 href，保留文字
  const clone = el.cloneNode(true) as Element;
  for (const a of Array.from(clone.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    if (!/^https?:/i.test(href)) a.removeAttribute('href');
  }

  const html = DOMPurify.sanitize(clone.outerHTML, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
  });
  if (!html.trim()) return null;

  return {
    id: `${chapterId}:${index}`,
    html,
    text,
    hash: cyrb53(text || html),
  };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

export async function parseEpub(file: File): Promise<ParsedBook> {
  const buffer = await file.arrayBuffer();
  const bookId = (await sha256Hex(buffer)).slice(0, 32);

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error('无效的 EPUB：文件不是有效的压缩包');
  }
  const lookup = createLookup(zip);

  // 1. container.xml → OPF 路径
  const containerXml = await readText(lookup, 'META-INF/container.xml');
  if (!containerXml) throw new Error('无效的 EPUB：缺少 META-INF/container.xml');
  const opfPath = local(parseXml(containerXml, 'container.xml'), 'rootfile')[0]?.getAttribute(
    'full-path',
  );
  if (!opfPath) throw new Error('无效的 EPUB：找不到 OPF 文件路径');

  // 2. OPF：元数据 / manifest / spine
  const opfText = await readText(lookup, opfPath);
  if (!opfText) throw new Error('无效的 EPUB：找不到 OPF 文件');
  const opf = parseXml(opfText, 'OPF');

  const title = norm(local(opf, 'title')[0]?.textContent) || file.name.replace(/\.epub$/i, '');
  const author = norm(local(opf, 'creator')[0]?.textContent) || undefined;

  const manifest = new Map<string, ManifestItem>();
  for (const item of local(opf, 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (!id || !href) continue;
    manifest.set(id, {
      href,
      mediaType: item.getAttribute('media-type') ?? '',
      properties: item.getAttribute('properties') ?? '',
    });
  }
  const spineIds = local(opf, 'itemref')
    .map((r) => r.getAttribute('idref'))
    .filter((id): id is string => !!id);
  if (spineIds.length === 0) throw new Error('无效的 EPUB：spine 为空');

  // 3. 目录标题表
  const toc = await readToc(lookup, opf, manifest, opfPath);

  // 4. 按 spine 顺序逐章解析
  const chapters: Chapter[] = [];
  for (const itemId of spineIds) {
    const item = manifest.get(itemId);
    if (!item || !item.mediaType.includes('html')) continue;

    const path = resolvePath(opfPath, item.href);
    const html = await readText(lookup, path);
    if (!html) continue;

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const body = doc.body;
    if (!body) continue;

    await inlineImages(body, path, lookup);

    const index = chapters.length;
    const chapterId = `${bookId}:c${index}`;

    const blocks: Element[] = [];
    collectBlocks(body, blocks);

    const paragraphs: Paragraph[] = [];
    for (const el of blocks) {
      const p = toParagraph(el, chapterId, paragraphs.length);
      if (p) paragraphs.push(p);
    }
    if (paragraphs.length === 0) continue; // 空白页、纯封面页等

    const headingTitle = norm(body.querySelector('h1,h2,h3')?.textContent);
    chapters.push({
      id: chapterId,
      bookId,
      index,
      title: toc.get(path) ?? (headingTitle || `第 ${index + 1} 章`),
      paragraphs,
    });
  }

  if (chapters.length === 0) throw new Error('这本 EPUB 里没有解析到任何正文');

  const metas: ChapterMeta[] = chapters.map((c) => ({ id: c.id, index: c.index, title: c.title }));
  const book: Book = {
    id: bookId,
    title,
    author,
    format: 'epub',
    chapters: metas,
    addedAt: Date.now(),
  };
  return { book, chapters };
}
