import DOMPurify from 'dompurify';

/* ------------------------------------------------------------------ */
/* 公共常量                                                            */
/* ------------------------------------------------------------------ */

/** 单张图片超过这个大小就丢弃（图片会以 data URI 形式内嵌，避免撑爆内存） */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** 封面压缩目标最大宽度（px）与质量 */
export const COVER_MAX_WIDTH = 400;
export const COVER_QUALITY = 0.82;
export const COVER_MIN_SIDE = 120;
export const COVER_FALLBACK_MAX_BYTES = 1.5 * 1024 * 1024;

export const IMAGE_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

export const ALLOWED_TAGS = [
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'div', 'span', 'section',
  'article', 'aside', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody',
  'tfoot', 'tr', 'th', 'td', 'caption', 'pre', 'code', 'figure', 'figcaption', 'img',
  'a', 'em', 'strong', 'b', 'i', 'u', 's', 'sub', 'sup', 'small', 'br', 'ruby', 'rt',
  'rp', 'cite', 'q', 'abbr', 'mark', 'del', 'ins',
];

export const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'colspan', 'rowspan'];

let purifyHookRegistered = false;

function ensurePurifyHook(): void {
  if (purifyHookRegistered) return;
  if (typeof DOMPurify.addHook !== 'function') return;
  // 外部链接一律新窗口打开，避免点击后离开阅读器
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
  purifyHookRegistered = true;
}

/** 经统一白名单清洗 HTML */
export function sanitizeHtml(dirty: string): string {
  ensurePurifyHook();
  return DOMPurify.sanitize(dirty, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
  });
}

/* ------------------------------------------------------------------ */
/* 文本与哈希工具                                                       */
/* ------------------------------------------------------------------ */

export const norm = (s: string | null | undefined): string =>
  (s ?? '').replace(/\s+/g, ' ').trim();

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 同步的 53 位哈希（cyrb53），用作段落缓存键 */
export function cyrb53(str: string, seed = 0): string {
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

export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 去掉文件名扩展名（兼容 .fb2.zip 等双扩展名） */
export function stripBookExtension(fileName: string): string {
  return fileName
    .replace(/\.fb2\.zip$/i, '')
    .replace(/\.(epub|txt|fb2|rtf|pdf|mobi|azw3|azw|kf8)$/i, '')
    .trim();
}

/* ------------------------------------------------------------------ */
/* 封面压缩                                                            */
/* ------------------------------------------------------------------ */

export interface DecodedCover {
  dataUrl: string;
  width: number;
  height: number;
}

export function blobToDataUrl(blob: Blob): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (typeof FileReader === 'undefined') {
      resolve(undefined);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(blob);
  });
}

/** 将封面图片 Blob 解码并用 Canvas 等比压缩；压缩失败时降级用 FileReader 直接转 Data URL（< 1.5MB） */
export async function decodeAndCompressCover(blob: Blob): Promise<DecodedCover | undefined> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined;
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
    console.warn('[cover] Canvas 压缩失败，尝试降级 FileReader：', err);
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
