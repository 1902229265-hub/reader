import JSZip from 'jszip';
import type { BookFormat } from '../types';
import { parseEpub } from './epub';
import { parseFb2 } from './fb2';
import { parsePdf } from './pdf';
import {
  DEFAULT_PDF_IMPORT_BUDGET,
  PdfImportError,
  type ImportProgressCallback,
} from './pdfImportTypes';
import { parseRtf } from './rtf';
import { parseTxt } from './txt';
import type { ParsedBook } from './types';

export type { ParsedBook } from './types';
export type { ImportProgressCallback, PdfImportProgress } from './pdfImportTypes';

const MB = 1024 * 1024;

/**
 * 开放导入的扩展名单一数据源。
 * 书架的文件选择框 accept 与拖放过滤统一从此常量读取。
 */
export const SUPPORTED_EXTENSIONS = ['.epub', '.txt', '.fb2', '.fb2.zip', '.rtf', '.pdf'] as const;

/** 文件选择框 accept：将双扩展名 .fb2.zip 映射为 .zip 以兼容各系统文件对话框（拖放与解析仍严格校验 .fb2.zip） */
export const ACCEPT_FILE_TYPES = SUPPORTED_EXTENSIONS.map((ext) =>
  ext === '.fb2.zip' ? '.zip' : ext,
).join(',');

/** 各格式单文件大小上限（字节） */
export const FORMAT_MAX_BYTES: Record<BookFormat, number> = {
  txt: 30 * MB,
  rtf: 30 * MB,
  fb2: 50 * MB,
  epub: 150 * MB,
  pdf: 150 * MB,
  mobi: 100 * MB,
};

/** 明显是非文本格式的扩展名：魔数未命中已知电子书格式时直接拒绝，不回退按 TXT 解析 */
const REJECTED_NON_TEXT_EXTENSIONS = new Set([
  'docx',
  'doc',
  'xlsx',
  'xls',
  'pptx',
  'ppt',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'bmp',
  'ico',
  'svg',
  'tif',
  'tiff',
  'avif',
  'mp3',
  'mp4',
  'wav',
  'flac',
  'ogg',
  'm4a',
  'avi',
  'mkv',
  'mov',
  'wmv',
  'webm',
  'exe',
  'dll',
  'msi',
  'dmg',
  'pkg',
  'apk',
  'iso',
  'rar',
  '7z',
  'tar',
  'gz',
  'bz2',
  'xz',
  'bin',
  'wasm',
  'sqlite',
  'db',
  'mobi',
  'azw',
  'azw3',
  'kf8',
]);

/** 根据文件名判断是否在当前阶段支持的扩展名清单中（用于拖放过滤） */
export function isSupportedBookFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function getFileExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fb2.zip';
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot + 1) : '';
}

function hasAsciiAt(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset < 0 || bytes.length < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function isZipHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

function startsWithRtfHeader(bytes: Uint8Array): boolean {
  let i = 0;
  // 跳过可选 UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  // 跳过前导空白
  while (i < bytes.length && i < 64 && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
    i++;
  }
  return hasAsciiAt(bytes, i, '{\\rtf');
}

function looksLikeFb2Xml(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 4096);
  if (sampleLen < 12) return false;

  let head: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    head = new TextDecoder('utf-16le').decode(bytes.subarray(2, sampleLen));
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    head = new TextDecoder('utf-16be').decode(bytes.subarray(2, sampleLen));
  } else {
    let ascii = '';
    for (let i = 0; i < sampleLen; i++) {
      ascii += String.fromCharCode(bytes[i]);
    }
    head = ascii;
  }

  return /<FictionBook\b/i.test(head);
}

function hasPdfHeaderWithin1024(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 结合文件头魔数与内容识别真实格式（内容优先于扩展名）：
 * - 前 1024 字节内含 %PDF- → pdf
 * - 偏移 60 处为 BOOKMOBI → mobi
 * - PK 开头（ZIP）→ 检查内部是 EPUB 还是 .fb2.zip
 * - {\rtf 开头 → rtf
 * - XML 且含 <FictionBook → fb2
 * - 扩展名明显是非文本格式 → 直接拒绝
 * - 其余按 txt
 */
export async function detectBookFormat(
  buffer: ArrayBuffer,
  fileName: string,
  mimeType?: string,
): Promise<BookFormat> {
  const bytes = new Uint8Array(buffer);
  const ext = getFileExtension(fileName);
  const isDeclaredPdf = ext === 'pdf' || (mimeType ?? '').toLowerCase() === 'application/pdf';

  // 1. PDF（规范允许 %PDF- 出现在前 1024 字节内）
  if (hasPdfHeaderWithin1024(bytes)) {
    return 'pdf';
  }

  // 声明为 PDF（扩展名 .pdf/.PDF 或 MIME application/pdf）但无有效 PDF 头时，严禁回退按 TXT 解析
  if (isDeclaredPdf) {
    throw new Error('无效或损坏的 PDF 文件');
  }

  // 2. MOBI / AZW3（PDB 头部偏移 60 为 BOOKMOBI）
  if (hasAsciiAt(bytes, 60, 'BOOKMOBI')) {
    return 'mobi';
  }

  // 3. ZIP 类（EPUB / .fb2.zip）
  if (isZipHeader(bytes)) {
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch {
      throw new Error('压缩包已损坏，无法导入');
    }
    let hasEpubContainer = false;
    let hasFb2Entry = false;
    zip.forEach((relativePath, entry) => {
      if (entry.dir) return;
      const lower = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      if (lower === 'meta-inf/container.xml') hasEpubContainer = true;
      if (lower.endsWith('.fb2')) hasFb2Entry = true;
    });
    if (hasEpubContainer) return 'epub';
    if (hasFb2Entry) return 'fb2';
    throw new Error('暂不支持该格式');
  }

  // 4. RTF
  if (startsWithRtfHeader(bytes)) {
    return 'rtf';
  }

  // 5. FB2 XML
  if (looksLikeFb2Xml(bytes)) {
    return 'fb2';
  }

  // 6. 扩展名明显是非文本格式时直接拒绝，不回退按 TXT 解析
  if (ext && REJECTED_NON_TEXT_EXTENSIONS.has(ext)) {
    throw new Error('暂不支持该格式');
  }

  return 'txt';
}

export function assertFileSizeBeforeRead(file: File): void {
  const ext = getFileExtension(file.name);
  const isPdf = ext === 'pdf' || (file.type ?? '').toLowerCase() === 'application/pdf';
  if (isPdf && file.size > DEFAULT_PDF_IMPORT_BUDGET.maxFileBytes) {
    console.error('[pdf] 文件体积超限：', {
      size: file.size,
      limit: DEFAULT_PDF_IMPORT_BUDGET.maxFileBytes,
    });
    throw new PdfImportError('FILE_TOO_LARGE', '这个 PDF 文件太大，暂时无法导入');
  }
  const maxAny = Math.max(...Object.values(FORMAT_MAX_BYTES));
  if (file.size > maxAny) {
    const limitMb = Math.round(maxAny / MB);
    throw new PdfImportError('FILE_TOO_LARGE', `文件过大，最大支持 ${limitMb}MB`);
  }
}

function assertFileSize(format: BookFormat, byteLength: number): void {
  const limit = FORMAT_MAX_BYTES[format];
  if (byteLength > limit) {
    const limitMb = Math.round(limit / MB);
    if (format === 'pdf') {
      console.error('[pdf] 文件体积超限：', { byteLength, limit });
      throw new PdfImportError('FILE_TOO_LARGE', '这个 PDF 文件太大，暂时无法导入');
    }
    throw new Error(`文件过大，${format.toUpperCase()} 格式最大支持 ${limitMb}MB`);
  }
}

export interface ParseBookOptions {
  signal?: AbortSignal;
  onProgress?: ImportProgressCallback;
}

/** 统一解析入口：先校验体积再读字节，按真实文件内容分发 */
export async function parseBookFile(
  file: File,
  onProgressOrOptions?: ImportProgressCallback | ParseBookOptions,
): Promise<ParsedBook> {
  const opts: ParseBookOptions =
    typeof onProgressOrOptions === 'function'
      ? { onProgress: onProgressOrOptions }
      : (onProgressOrOptions ?? {});

  // 在调用 file.arrayBuffer() 之前先拦截超体积文件
  assertFileSizeBeforeRead(file);
  if (opts.signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }

  const buffer = await file.arrayBuffer();
  if (opts.signal?.aborted) {
    throw new PdfImportError('CANCELLED', '已取消导入');
  }
  if (buffer.byteLength === 0) {
    throw new Error('文件内容为空，无法导入');
  }

  const format = await detectBookFormat(buffer, file.name, file.type);
  assertFileSize(format, buffer.byteLength);

  switch (format) {
    case 'epub':
      return parseEpub(file);
    case 'txt':
      return parseTxt(file, buffer);
    case 'fb2':
      return parseFb2(file, buffer);
    case 'rtf':
      return parseRtf(file, buffer);
    case 'pdf':
      return parsePdf(file, buffer, { signal: opts.signal, onProgress: opts.onProgress });
    case 'mobi':
      throw new Error('暂不支持该格式');
  }
}
