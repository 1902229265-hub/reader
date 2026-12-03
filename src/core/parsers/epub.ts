import JSZip from 'jszip';
import DOMPurify from 'dompurify';
import type { Book, Chapter, ChapterMeta, Paragraph } from '../types';
import type { ParsedBook } from './types';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 单张图片超过这个大小就丢弃（图片会以 data URI 形式内嵌，避免撑爆内存） */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** 封面压缩目标最大宽度（px）与质量 */
const COVER_MAX_WIDTH = 400;
const COVER_QUALITY = 0.82;

const IMAGE_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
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

/** 把 href 按所在文件的路径解析成 zip 内的规范相对路径（统一正斜杠、去掉 #锚点/?查询/前导斜杠并解码） */
function resolvePath(basePath: string, href: string): string {
  const normBase = basePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const clean = safeDecode((href.split('#')[0] ?? '').split('?')[0] ?? '').replace(/\\/g, '/');
  const baseDir = normBase.includes('/') ? normBase.slice(0, normBase.lastIndexOf('/') + 1) : '';
  const raw = clean.startsWith('/') ? clean.replace(/^\/+/, '') : baseDir + clean;
  const out: string[] = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

type Lookup = (path: string) => JSZip.JSZipObject | undefined;

/** zip 内文件查找：精确路径 → 忽略大小写 → 路径后缀 / 文件名兜底 */
function createLookup(zip: JSZip): Lookup {
  const exact = new Map<string, JSZip.JSZipObject>();
  const lower = new Map<string, JSZip.JSZipObject>();
  const allEntries: Array<{ lowerPath: string; file: JSZip.JSZipObject }> = [];

  zip.forEach((relativePath, file) => {
    if (file.dir) return;
    const normPath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const low = normPath.toLowerCase();
    exact.set(normPath, file);
    lower.set(low, file);
    allEntries.push({ lowerPath: low, file });
  });

  return (path) => {
    const normPath = safeDecode(path).replace(/\\/g, '/').replace(/^\/+/, '');
    const direct = exact.get(normPath) ?? lower.get(normPath.toLowerCase());
    if (direct) return direct;

    const targetLower = normPath.toLowerCase();
    const suffix = `/${targetLower}`;
    const bySuffix = allEntries.find((e) => e.lowerPath.endsWith(suffix));
    if (bySuffix) return bySuffix.file;

    const basename = targetLower.split('/').pop();
    if (basename) {
      const baseSuffix = `/${basename}`;
      const byBasename = allEntries.find(
        (e) => e.lowerPath === basename || e.lowerPath.endsWith(baseSuffix),
      );
      if (byBasename) return byBasename.file;
    }

    return undefined;
  };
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
/* 封面提取与压缩                                                       */
/* ------------------------------------------------------------------ */

function isImageManifestItem(item: ManifestItem): boolean {
  if (item.mediaType.toLowerCase().startsWith('image/')) return true;
  const ext = item.href.split('.').pop()?.toLowerCase() ?? '';
  return ext in IMAGE_MIME;
}

const COVER_MIN_SIDE = 120;
const COVER_FALLBACK_MAX_BYTES = 1.5 * 1024 * 1024;

interface DecodedCover {
  dataUrl: string;
  width: number;
  height: number;
}

function blobToDataUrl(blob: Blob): Promise<string | undefined> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(blob);
  });
}

/** 将封面图片 Blob 解码并用 Canvas 等比压缩；压缩失败时降级用 FileReader 直接转 Data URL（< 1.5MB） */
async function decodeAndCompressCover(blob: Blob): Promise<DecodedCover | undefined> {
  if (typeof document === 'undefined') return undefined;
  let url: string | null = null;
  let natW = 0;
  let natH = 0;
  try {
    const img = new Image();
    url = URL.createObjectURL(blob);
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = url!;
    });

    natW = img.naturalWidth;
    natH = img.naturalHeight;
    if (natW <= 0 || natH <= 0) {
      throw new Error(`Invalid image dimensions: ${natW}x${natH}`);
    }

    const scale = natW > COVER_MAX_WIDTH ? COVER_MAX_WIDTH / natW : 1;
    const targetW = Math.max(1, Math.round(natW * scale));
    const targetH = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable');
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);

    const webp = canvas.toDataURL('image/webp', COVER_QUALITY);
    const dataUrl = webp.startsWith('data:image/webp')
      ? webp
      : canvas.toDataURL('image/jpeg', COVER_QUALITY);

    return { dataUrl, width: natW, height: natH };
  } catch (err) {
    console.warn('[epub-cover] Canvas 压缩失败，尝试降级 FileReader：', err);
    if (blob.size > 0 && blob.size <= COVER_FALLBACK_MAX_BYTES) {
      const rawUrl = await blobToDataUrl(blob);
      if (rawUrl) {
        return {
          dataUrl: rawUrl,
          width: natW || COVER_MIN_SIDE,
          height: natH || COVER_MIN_SIDE,
        };
      }
    }
    return undefined;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

async function readCoverFromEntry(
  entry: JSZip.JSZipObject,
  imgPath: string,
): Promise<DecodedCover | undefined> {
  const ext = imgPath.split('.').pop()?.toLowerCase() ?? '';
  const mime = IMAGE_MIME[ext] ?? 'image/jpeg';
  const buf = await entry.async('arraybuffer');
  if (buf.byteLength === 0) return undefined;
  return decodeAndCompressCover(new Blob([buf], { type: mime }));
}

async function readCoverCandidate(
  lookup: Lookup,
  imgPath: string,
): Promise<DecodedCover | undefined> {
  const ext = imgPath.split('.').pop()?.toLowerCase() ?? '';
  if (!(ext in IMAGE_MIME)) return undefined;
  const entry = lookup(imgPath);
  if (!entry) {
    console.info('[epub-cover] ZIP 未命中候选路径:', imgPath);
    return undefined;
  }
  console.info('[epub-cover] ZIP 命中候选路径:', imgPath, '->', entry.name);
  return readCoverFromEntry(entry, entry.name);
}

async function readAndCompressCover(
  lookup: Lookup,
  imgPath: string,
): Promise<string | undefined> {
  const res = await readCoverCandidate(lookup, imgPath);
  return res?.dataUrl;
}

const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** 从页面 HTML 收集所有 <img> 与 SVG <image>（DOM + 正则双重兼容命名空间与自闭合标签） */
function collectPageImageSrcs(html: string): string[] {
  const srcs: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string | null | undefined) => {
    const val = raw?.trim();
    if (!val || seen.has(val)) return;
    seen.add(val);
    srcs.push(val);
  };

  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    push(img.getAttribute('src'));
  }

  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    if (el.localName.toLowerCase() !== 'image') continue;
    push(
      el.getAttributeNS(XLINK_NS, 'href') ??
        el.getAttribute('xlink:href') ??
        el.getAttribute('href'),
    );
  }

  // 正则兜底：防止某些 XHTML/SVG 自闭合 <image xlink:href="..."> 被 HTML5 解析器丢失属性
  const imgTagRe = /<(?:img|image)\b[^>]*?(?:src|xlink:href|href)\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTagRe.exec(html)) !== null) {
    push(match[1]);
  }

  return srcs;
}

async function extractCoverFromSpinePages(
  lookup: Lookup,
  manifest: Map<string, ManifestItem>,
  opfPath: string,
  spineIds: string[],
): Promise<string | undefined> {
  let checkedPages = 0;

  for (const itemId of spineIds) {
    if (checkedPages >= 3) break;
    const item = manifest.get(itemId);
    if (!item) continue;
    if (!item.mediaType.includes('html') && !/\.(?:x?html?|htm)$/i.test(item.href)) continue;
    checkedPages++;

    const pagePath = resolvePath(opfPath, item.href);
    const html = await readText(lookup, pagePath);
    if (!html) continue;

    const srcs = collectPageImageSrcs(html);
    if (srcs.length === 0) continue;
    console.info(`[epub-cover] spine 第 ${checkedPages} 页 (${pagePath}) 找到图片候选:`, srcs);

    let best: DecodedCover | undefined;
    let bestArea = 0;

    for (const src of srcs) {
      let candidate: DecodedCover | undefined;
      if (src.startsWith('data:image/')) {
        try {
          const blob = await (await fetch(src)).blob();
          candidate = await decodeAndCompressCover(blob);
        } catch {
          candidate = undefined;
        }
      } else if (!/^https?:/i.test(src)) {
        const imgPath = resolvePath(pagePath, src);
        candidate = await readCoverCandidate(lookup, imgPath);
      }

      if (!candidate) continue;
      if (candidate.width < COVER_MIN_SIDE || candidate.height < COVER_MIN_SIDE) continue;
      const area = candidate.width * candidate.height;
      if (area > bestArea) {
        bestArea = area;
        best = candidate;
      }
    }

    if (best) {
      console.info(
        `[epub-cover] 命中 spine 第 ${checkedPages} 页封面 (${best.width}x${best.height})，Data URL 长度: ${best.dataUrl.length}`,
      );
      return best.dataUrl;
    }
  }

  return undefined;
}

async function extractCoverFromZipScan(zip: JSZip): Promise<string | undefined> {
  const coverNamed: Array<{ path: string; file: JSZip.JSZipObject; size: number }> = [];
  const otherImages: Array<{ path: string; file: JSZip.JSZipObject; size: number }> = [];

  zip.forEach((relativePath, file) => {
    if (file.dir) return;
    const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
    if (!(ext in IMAGE_MIME)) return;
    // JSZip 内部压缩/未压缩尺寸估计，用于把大图排在前面
    const internal = file as JSZip.JSZipObject & {
      _data?: { uncompressedSize?: number; compressedSize?: number };
    };
    const size = internal._data?.uncompressedSize ?? internal._data?.compressedSize ?? 0;
    const entry = { path: relativePath, file, size };
    if (/cover/i.test(relativePath)) {
      coverNamed.push(entry);
    } else {
      otherImages.push(entry);
    }
  });

  coverNamed.sort((a, b) => b.size - a.size);
  for (const item of coverNamed) {
    console.info('[epub-cover] ZIP 扫描命中含 cover 图片:', item.path);
    const decoded = await readCoverFromEntry(item.file, item.path);
    if (decoded) {
      console.info(
        `[epub-cover] ZIP 兜底封面成功 (${decoded.width}x${decoded.height})，Data URL 长度: ${decoded.dataUrl.length}`,
      );
      return decoded.dataUrl;
    }
  }

  otherImages.sort((a, b) => b.size - a.size);
  for (const item of otherImages.slice(0, 8)) {
    const decoded = await readCoverFromEntry(item.file, item.path);
    if (decoded && decoded.width >= COVER_MIN_SIDE && decoded.height >= COVER_MIN_SIDE) {
      console.info(
        `[epub-cover] ZIP 最大图兜底成功 (${item.path}, ${decoded.width}x${decoded.height})，Data URL 长度: ${decoded.dataUrl.length}`,
      );
      return decoded.dataUrl;
    }
  }

  return undefined;
}

/**
 * 封面提取优先级（任一步成功即停止）：
 * 1. spine 前 3 页 HTML/XHTML 中的封面图（兼容 <img> 与 SVG <image>，过滤小图标取面积最大者）；
 * 2. OPF manifest 中 properties="cover-image" 与 <meta name="cover" content="...">；
 * 3. 遍历 OPF manifest 与 ZIP 内全部图片（优先含 cover 且体积最大，其次 ZIP 内尺寸较大的图片）。
 */
async function extractCover(
  zip: JSZip,
  lookup: Lookup,
  opf: Document,
  manifest: Map<string, ManifestItem>,
  opfPath: string,
  spineIds: string[],
): Promise<string | undefined> {
  // 调试日志：打印 ZIP 内全部图片文件与 spine 前 3 项，方便排查封面缺失
  const zipImages: string[] = [];
  zip.forEach((relativePath, file) => {
    if (file.dir) return;
    const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
    if (ext in IMAGE_MIME) zipImages.push(relativePath);
  });
  const firstSpinePaths = spineIds
    .slice(0, 3)
    .map((id) => manifest.get(id)?.href ?? `(missing:${id})`);
  console.info('[epub-cover] 开始提取封面', {
    opfPath,
    firstSpinePaths,
    zipImageCount: zipImages.length,
    zipImagesSample: zipImages.slice(0, 30),
  });

  // 1. spine 前 3 页
  const fromSpine = await extractCoverFromSpinePages(lookup, manifest, opfPath, spineIds);
  if (fromSpine) return fromSpine;

  // 2a. EPUB3 properties="cover-image"
  for (const item of manifest.values()) {
    if (!isImageManifestItem(item)) continue;
    if (item.properties.split(/\s+/).includes('cover-image')) {
      const p = resolvePath(opfPath, item.href);
      console.info('[epub-cover] 尝试 EPUB3 cover-image:', p);
      const cover = await readAndCompressCover(lookup, p);
      if (cover) {
        console.info('[epub-cover] EPUB3 cover-image 成功，Data URL 长度:', cover.length);
        return cover;
      }
    }
  }

  // 2b. EPUB2 <meta name="cover" content="...">
  for (const meta of local(opf, 'meta')) {
    const name = meta.getAttribute('name')?.toLowerCase();
    if (name !== 'cover') continue;
    const content = meta.getAttribute('content')?.trim();
    if (!content) continue;

    const byId = manifest.get(content);
    if (byId && isImageManifestItem(byId)) {
      const p = resolvePath(opfPath, byId.href);
      console.info('[epub-cover] 尝试 EPUB2 meta cover (byId):', p);
      const cover = await readAndCompressCover(lookup, p);
      if (cover) {
        console.info('[epub-cover] EPUB2 meta cover 成功，Data URL 长度:', cover.length);
        return cover;
      }
    }
    const directPath = resolvePath(opfPath, content);
    console.info('[epub-cover] 尝试 EPUB2 meta cover (direct):', directPath);
    const direct = await readAndCompressCover(lookup, directPath);
    if (direct) {
      console.info('[epub-cover] EPUB2 meta cover (direct) 成功，Data URL 长度:', direct.length);
      return direct;
    }
  }

  // 3a. OPF manifest 中 id / href 包含 cover 的图片
  for (const [id, item] of manifest.entries()) {
    if (!isImageManifestItem(item)) continue;
    if (/cover/i.test(id) || /cover/i.test(item.href)) {
      const p = resolvePath(opfPath, item.href);
      console.info('[epub-cover] 尝试 manifest cover 启发式:', p);
      const cover = await readAndCompressCover(lookup, p);
      if (cover) {
        console.info('[epub-cover] manifest cover 成功，Data URL 长度:', cover.length);
        return cover;
      }
    }
  }

  // 3b. 遍历 ZIP 全部图片兜底
  const fromZip = await extractCoverFromZipScan(zip);
  if (fromZip) return fromZip;

  console.info('[epub-cover] 未提取到封面图，将使用莫兰迪默认封面');
  return undefined;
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

  // 3. 目录标题表 & 封面图
  const [toc, cover] = await Promise.all([
    readToc(lookup, opf, manifest, opfPath),
    extractCover(zip, lookup, opf, manifest, opfPath, spineIds),
  ]);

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
    ...(cover ? { cover } : {}),
    format: 'epub',
    chapters: metas,
    addedAt: Date.now(),
  };
  return { book, chapters };
}
