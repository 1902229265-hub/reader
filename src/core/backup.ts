import type { IndexableType } from 'dexie';
import { db } from './db';
import type { GlossRecord, Progress, TranslationRecord, VocabEntry } from './types';
import {
  FONT_STACKS,
  THEMES,
  useReaderSettings,
  type FontKey,
  type ThemeKey,
  type TranslationMode,
  type VocabLevel,
} from '../reader/useReaderSettings';
import { invalidateAnnotations } from '../vocab/useAnnotation';

export const BACKUP_APP_ID = 'bilingual-reader';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 50 * 1024 * 1024; // 50 MB

/** 严格白名单：db.settings 不导出任何键（不含 API Key、Base URL 与词表缓存） */
export const SETTINGS_EXPORT_WHITELIST: readonly string[] = [];

const CHUNK_SIZE = 500;

const MAX_COUNTS = {
  vocab: 50_000,
  progress: 5_000,
  booksMeta: 5_000,
  translations: 200_000,
  glosses: 200_000,
} as const;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_FONTS = new Set<string>(Object.keys(FONT_STACKS));
const VALID_THEMES = new Set<string>(Object.keys(THEMES));
const VALID_TRANS_MODES = new Set<string>(['off', 'bilingual', 'translation']);
const VALID_VOCAB_LEVELS = new Set<string>([
  'zk',
  'gk',
  'cet4',
  'cet6',
  'ky',
  'ielts_toefl',
  'custom',
]);

export interface BackupBookMeta {
  id: string;
  title: string;
  author?: string;
}

export interface BackupReaderSettings {
  font?: FontKey;
  fontSize?: number;
  lineHeight?: number;
  paragraphGap?: number;
  pageWidth?: number;
  theme?: ThemeKey;
  translationMode?: TranslationMode;
  annotateEnabled?: boolean;
  vocabLevel?: VocabLevel;
  vocabFreqThreshold?: number;
}

export interface ExportBackupOptions {
  includeTranslations: boolean;
  includeGlosses: boolean;
  onProgress?: (message: string) => void;
}

export interface ExportBackupResult {
  blob: Blob;
  filename: string;
  counts: {
    vocab: number;
    progress: number;
    booksMeta: number;
    translations: number;
    glosses: number;
  };
}

export interface ParsedBackupData {
  exportedAt: number;
  booksMeta: BackupBookMeta[];
  readerSettings: BackupReaderSettings | null;
  vocab: VocabEntry[];
  progress: Progress[];
  translations: TranslationRecord[];
  glosses: GlossRecord[];
  discardedCount: number;
}

export interface BackupPreview {
  data: ParsedBackupData;
  savedVocabCount: number;
  masteredCount: number;
  progressCount: number;
  translationsCount: number;
  glossesCount: number;
  hasReaderSettings: boolean;
  missingBooks: Array<{ id: string; title: string }>;
  discardedCount: number;
}

export interface TableImportStats {
  added: number;
  updated: number;
  skipped: number;
  error?: string;
}

export interface ImportBackupResult {
  vocab: TableImportStats;
  progress: TableImportStats;
  translations: TableImportStats;
  glosses: TableImportStats;
  readerSettingsApplied: boolean;
  discardedCount: number;
}

function formatDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 安全读取自有属性，拒绝原型链污染键名 */
function safeGet(obj: Record<string, unknown>, key: string): unknown {
  if (FORBIDDEN_KEYS.has(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function readBoundedString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number,
  allowEmpty = false,
): string | null {
  const raw = safeGet(obj, key);
  if (typeof raw !== 'string') return null;
  if (raw.length > maxLen) return null;
  if (!allowEmpty && raw.trim().length === 0) return null;
  return raw;
}

function readOptionalBoundedString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number,
): string | undefined {
  const raw = safeGet(obj, key);
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.length > maxLen) return undefined;
  return raw;
}

function readPositiveNumber(obj: Record<string, unknown>, key: string): number | null {
  const raw = safeGet(obj, key);
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function readNonNegInt(obj: Record<string, unknown>, key: string): number | null {
  const raw = safeGet(obj, key);
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return null;
  return raw;
}

/* ------------------------------------------------------------------ */
/* 导出：游标式主键分页 + Blob 分段拼接                                  */
/* ------------------------------------------------------------------ */

interface CursorReadableTable<T> {
  orderBy(index: string): { limit(n: number): { toArray(): Promise<T[]> } };
  where(index: string): {
    above(key: IndexableType): { limit(n: number): { toArray(): Promise<T[]> } };
  };
}

async function appendTableByCursor<T>(
  parts: BlobPart[],
  fieldName: string,
  table: CursorReadableTable<T>,
  getKey: (item: T) => IndexableType,
  label: string,
  onProgress?: (msg: string) => void,
): Promise<number> {
  parts.push(`"${fieldName}":[`);
  let total = 0;
  let lastKey: IndexableType | undefined;
  let isFirstItem = true;

  while (true) {
    const batch =
      lastKey === undefined
        ? await table.orderBy(':id').limit(CHUNK_SIZE).toArray()
        : await table.where(':id').above(lastKey).limit(CHUNK_SIZE).toArray();

    if (batch.length === 0) break;

    const chunkPieces: string[] = [];
    for (const item of batch) {
      chunkPieces.push((isFirstItem ? '' : ',') + JSON.stringify(item));
      isFirstItem = false;
    }
    parts.push(chunkPieces.join(''));

    total += batch.length;
    lastKey = getKey(batch[batch.length - 1]);
    onProgress?.(`正在导出${label}（已处理 ${total} 条）…`);

    if (batch.length < CHUNK_SIZE) break;
  }

  parts.push(']');
  return total;
}

function pickWhitelistedReaderSettings(): BackupReaderSettings {
  const s = useReaderSettings.getState();
  return {
    font: s.font,
    fontSize: s.fontSize,
    lineHeight: s.lineHeight,
    paragraphGap: s.paragraphGap,
    pageWidth: s.pageWidth,
    theme: s.theme,
    translationMode: s.translationMode,
    annotateEnabled: s.annotateEnabled,
    vocabLevel: s.vocabLevel,
    vocabFreqThreshold: s.vocabFreqThreshold,
  };
}

export async function exportBackup(options: ExportBackupOptions): Promise<ExportBackupResult> {
  const { includeTranslations, includeGlosses, onProgress } = options;
  const now = Date.now();
  const parts: BlobPart[] = [];

  onProgress?.('正在读取书籍元信息与设置…');
  const books = await db.books.toArray();
  const booksMeta: BackupBookMeta[] = books.map((b) => ({
    id: b.id,
    title: b.title,
    ...(b.author ? { author: b.author } : {}),
  }));

  const readerSettings = pickWhitelistedReaderSettings();

  // 严格白名单导出 db.settings（当前白名单为空数组，不导出任何密钥或词表缓存）
  const whitelistedSettings: Record<string, unknown> = {};
  for (const key of SETTINGS_EXPORT_WHITELIST) {
    const entry = await db.settings.get(key);
    if (entry !== undefined) {
      whitelistedSettings[key] = entry.value;
    }
  }

  parts.push(
    `{"app":${JSON.stringify(BACKUP_APP_ID)},"version":${BACKUP_VERSION},"exportedAt":${now},"data":{`,
  );
  parts.push(`"booksMeta":${JSON.stringify(booksMeta)},`);
  parts.push(`"readerSettings":${JSON.stringify(readerSettings)},`);
  parts.push(`"settings":${JSON.stringify(whitelistedSettings)},`);

  const vocabCount = await appendTableByCursor<VocabEntry>(
    parts,
    'vocab',
    db.vocab,
    (item) => item.word,
    '生词本',
    onProgress,
  );
  parts.push(',');

  const progressCount = await appendTableByCursor<Progress>(
    parts,
    'progress',
    db.progress,
    (item) => item.bookId,
    '阅读进度',
    onProgress,
  );

  let translationsCount = 0;
  if (includeTranslations) {
    parts.push(',');
    translationsCount = await appendTableByCursor<TranslationRecord>(
      parts,
      'translations',
      db.translations,
      (item) => [item.paragraphHash, item.targetLang, item.model],
      '翻译缓存',
      onProgress,
    );
  }

  let glossesCount = 0;
  if (includeGlosses) {
    parts.push(',');
    glossesCount = await appendTableByCursor<GlossRecord>(
      parts,
      'glosses',
      db.glosses,
      (item) => [item.lemma, item.sentenceHash, item.model, item.targetLang],
      '释义缓存',
      onProgress,
    );
  }

  parts.push('}}');

  const blob = new Blob(parts, { type: 'application/json;charset=utf-8' });
  const filename = `reader-backup-${formatDate(now)}.json`;

  return {
    blob,
    filename,
    counts: {
      vocab: vocabCount,
      progress: progressCount,
      booksMeta: booksMeta.length,
      translations: translationsCount,
      glosses: glossesCount,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 导入校验与备份内去重（不可信输入防护）                                */
/* ------------------------------------------------------------------ */

function validateReaderSettings(raw: unknown): BackupReaderSettings | null {
  if (!isPlainObject(raw)) return null;
  const out: BackupReaderSettings = {};
  let hasAny = false;

  const font = safeGet(raw, 'font');
  if (typeof font === 'string' && VALID_FONTS.has(font)) {
    out.font = font as FontKey;
    hasAny = true;
  }

  const fontSize = safeGet(raw, 'fontSize');
  if (typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize >= 14 && fontSize <= 32) {
    out.fontSize = fontSize;
    hasAny = true;
  }

  const lineHeight = safeGet(raw, 'lineHeight');
  if (
    typeof lineHeight === 'number' &&
    Number.isFinite(lineHeight) &&
    lineHeight >= 1.2 &&
    lineHeight <= 2.6
  ) {
    out.lineHeight = lineHeight;
    hasAny = true;
  }

  const paragraphGap = safeGet(raw, 'paragraphGap');
  if (
    typeof paragraphGap === 'number' &&
    Number.isFinite(paragraphGap) &&
    paragraphGap >= 0 &&
    paragraphGap <= 2
  ) {
    out.paragraphGap = paragraphGap;
    hasAny = true;
  }

  const pageWidth = safeGet(raw, 'pageWidth');
  if (
    typeof pageWidth === 'number' &&
    Number.isFinite(pageWidth) &&
    pageWidth >= 480 &&
    pageWidth <= 1000
  ) {
    out.pageWidth = pageWidth;
    hasAny = true;
  }

  const theme = safeGet(raw, 'theme');
  if (typeof theme === 'string' && VALID_THEMES.has(theme)) {
    out.theme = theme as ThemeKey;
    hasAny = true;
  } else if (theme === 'system') {
    out.theme = 'white';
    hasAny = true;
  }

  const translationMode = safeGet(raw, 'translationMode');
  if (typeof translationMode === 'string' && VALID_TRANS_MODES.has(translationMode)) {
    out.translationMode = translationMode as TranslationMode;
    hasAny = true;
  }

  const annotateEnabled = safeGet(raw, 'annotateEnabled');
  if (typeof annotateEnabled === 'boolean') {
    out.annotateEnabled = annotateEnabled;
    hasAny = true;
  }

  const vocabLevel = safeGet(raw, 'vocabLevel');
  if (typeof vocabLevel === 'string' && VALID_VOCAB_LEVELS.has(vocabLevel)) {
    out.vocabLevel = vocabLevel as VocabLevel;
    hasAny = true;
  }

  const vocabFreqThreshold = safeGet(raw, 'vocabFreqThreshold');
  if (
    typeof vocabFreqThreshold === 'number' &&
    Number.isFinite(vocabFreqThreshold) &&
    vocabFreqThreshold >= 1000 &&
    vocabFreqThreshold <= 20000
  ) {
    out.vocabFreqThreshold = vocabFreqThreshold;
    hasAny = true;
  }

  return hasAny ? out : null;
}

function validateVocabRecord(raw: unknown): VocabEntry | null {
  if (!isPlainObject(raw)) return null;
  const wordRaw = readBoundedString(raw, 'word', 64);
  const definition = readBoundedString(raw, 'definition', 500, true);
  const mastered = safeGet(raw, 'mastered');
  const addedAt = readPositiveNumber(raw, 'addedAt');
  const updatedAt = readPositiveNumber(raw, 'updatedAt');

  if (!wordRaw || definition === null || typeof mastered !== 'boolean' || addedAt === null || updatedAt === null) {
    return null;
  }

  const word = wordRaw.trim().toLowerCase();
  if (!word) return null;

  const savedRaw = safeGet(raw, 'saved');
  const saved = typeof savedRaw === 'boolean' ? savedRaw : undefined;
  const pos = readOptionalBoundedString(raw, 'pos', 32);
  const contextSentence = readOptionalBoundedString(raw, 'contextSentence', 1000);
  const bookId = readOptionalBoundedString(raw, 'bookId', 128);

  let wordStartInSentence: number | undefined;
  let wordEndInSentence: number | undefined;
  if (contextSentence !== undefined) {
    const s = readNonNegInt(raw, 'wordStartInSentence');
    const e = readNonNegInt(raw, 'wordEndInSentence');
    if (s !== null && e !== null && s < e && e <= contextSentence.length) {
      wordStartInSentence = s;
      wordEndInSentence = e;
    }
  }

  return {
    word,
    lemma: word,
    ...(pos !== undefined ? { pos } : {}),
    definition,
    ...(contextSentence !== undefined ? { contextSentence } : {}),
    ...(wordStartInSentence !== undefined ? { wordStartInSentence } : {}),
    ...(wordEndInSentence !== undefined ? { wordEndInSentence } : {}),
    ...(bookId !== undefined ? { bookId } : {}),
    ...(saved !== undefined ? { saved } : {}),
    mastered,
    addedAt,
    updatedAt,
  };
}

function validateProgressRecord(raw: unknown): Progress | null {
  if (!isPlainObject(raw)) return null;
  const bookId = readBoundedString(raw, 'bookId', 128);
  const chapterIndex = readNonNegInt(raw, 'chapterIndex');
  const paragraphIndex = readNonNegInt(raw, 'paragraphIndex');
  const updatedAt = readPositiveNumber(raw, 'updatedAt');

  if (!bookId || chapterIndex === null || paragraphIndex === null || updatedAt === null) {
    return null;
  }
  return { bookId, chapterIndex, paragraphIndex, updatedAt };
}

function validateBookMeta(raw: unknown): BackupBookMeta | null {
  if (!isPlainObject(raw)) return null;
  const id = readBoundedString(raw, 'id', 128);
  const title = readBoundedString(raw, 'title', 300);
  if (!id || !title) return null;
  const author = readOptionalBoundedString(raw, 'author', 200);
  return { id, title, ...(author ? { author } : {}) };
}

function validateTranslationRecord(raw: unknown): TranslationRecord | null {
  if (!isPlainObject(raw)) return null;
  const paragraphHash = readBoundedString(raw, 'paragraphHash', 64);
  const targetLang = readBoundedString(raw, 'targetLang', 32);
  const model = readBoundedString(raw, 'model', 64);
  const text = readBoundedString(raw, 'text', 20_000);
  const createdAt = readPositiveNumber(raw, 'createdAt');

  if (!paragraphHash || !targetLang || !model || !text || createdAt === null) {
    return null;
  }
  return { paragraphHash, targetLang, model, text, createdAt };
}

function validateGlossRecord(raw: unknown): GlossRecord | null {
  if (!isPlainObject(raw)) return null;
  const lemmaRaw = readBoundedString(raw, 'lemma', 64);
  const sentenceHash = readBoundedString(raw, 'sentenceHash', 64);
  const model = readBoundedString(raw, 'model', 64);
  const targetLang = readBoundedString(raw, 'targetLang', 32);
  const pos = readBoundedString(raw, 'pos', 32, true);
  const meaning = readBoundedString(raw, 'meaning', 60, true);
  const skip = safeGet(raw, 'skip');
  const createdAt = readPositiveNumber(raw, 'createdAt');

  if (
    !lemmaRaw ||
    !sentenceHash ||
    !model ||
    !targetLang ||
    pos === null ||
    meaning === null ||
    typeof skip !== 'boolean' ||
    createdAt === null
  ) {
    return null;
  }

  return {
    lemma: lemmaRaw.trim().toLowerCase(),
    sentenceHash,
    model,
    targetLang,
    pos,
    meaning,
    skip,
    createdAt,
  };
}

function requireOptionalArray(
  data: Record<string, unknown>,
  key: string,
  maxLen: number,
  required: boolean,
): unknown[] {
  const val = safeGet(data, key);
  if (val === undefined) {
    if (required) {
      throw new Error(`备份文件缺少必填字段：${key}`);
    }
    return [];
  }
  if (!Array.isArray(val)) {
    throw new Error(`备份文件字段 ${key} 必须是数组`);
  }
  if (val.length > maxLen) {
    throw new Error(`备份文件字段 ${key} 记录数超过上限（最多 ${maxLen} 条）`);
  }
  return val;
}

export async function parseAndPreviewBackup(file: File): Promise<BackupPreview> {
  if (file.size > MAX_BACKUP_BYTES) {
    throw new Error('备份文件超过 50 MB 上限，请导出时不勾选翻译/释义缓存');
  }

  let parsed: unknown;
  try {
    const text = await file.text();
    parsed = JSON.parse(text);
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式');
  }

  if (!isPlainObject(parsed)) {
    throw new Error('备份文件格式无效：根节点必须是对象');
  }

  if (safeGet(parsed, 'app') !== BACKUP_APP_ID) {
    throw new Error('这不是「双语学习阅读器」的备份文件');
  }

  const version = safeGet(parsed, 'version');
  if (version !== BACKUP_VERSION) {
    throw new Error(`不支持的备份文件版本：${String(version)}（仅支持版本 ${BACKUP_VERSION}）`);
  }

  const rawData = safeGet(parsed, 'data');
  if (!isPlainObject(rawData)) {
    throw new Error('备份文件缺少有效的 data 字段');
  }

  const exportedAt = readPositiveNumber(parsed, 'exportedAt') ?? Date.now();

  const rawVocab = requireOptionalArray(rawData, 'vocab', MAX_COUNTS.vocab, true);
  const rawProgress = requireOptionalArray(rawData, 'progress', MAX_COUNTS.progress, true);
  const rawBooksMeta = requireOptionalArray(rawData, 'booksMeta', MAX_COUNTS.booksMeta, false);
  const rawTranslations = requireOptionalArray(
    rawData,
    'translations',
    MAX_COUNTS.translations,
    false,
  );
  const rawGlosses = requireOptionalArray(rawData, 'glosses', MAX_COUNTS.glosses, false);

  let discardedCount = 0;

  // booksMeta 校验与去重
  const booksMetaMap = new Map<string, BackupBookMeta>();
  for (const item of rawBooksMeta) {
    const valid = validateBookMeta(item);
    if (!valid) {
      discardedCount++;
      continue;
    }
    if (!booksMetaMap.has(valid.id)) {
      booksMetaMap.set(valid.id, valid);
    }
  }

  // vocab 校验与备份内去重（保留 updatedAt 最大的一条）
  const vocabMap = new Map<string, VocabEntry>();
  for (const item of rawVocab) {
    const valid = validateVocabRecord(item);
    if (!valid) {
      discardedCount++;
      continue;
    }
    const existing = vocabMap.get(valid.word);
    if (!existing || valid.updatedAt > existing.updatedAt) {
      vocabMap.set(valid.word, valid);
    }
  }

  // progress 校验与备份内去重（保留 updatedAt 最大的一条）
  const progressMap = new Map<string, Progress>();
  for (const item of rawProgress) {
    const valid = validateProgressRecord(item);
    if (!valid) {
      discardedCount++;
      continue;
    }
    const existing = progressMap.get(valid.bookId);
    if (!existing || valid.updatedAt > existing.updatedAt) {
      progressMap.set(valid.bookId, valid);
    }
  }

  // translations 校验与备份内去重
  const transMap = new Map<string, TranslationRecord>();
  for (const item of rawTranslations) {
    const valid = validateTranslationRecord(item);
    if (!valid) {
      discardedCount++;
      continue;
    }
    const key = `${valid.paragraphHash}\0${valid.targetLang}\0${valid.model}`;
    const existing = transMap.get(key);
    if (!existing || valid.createdAt > existing.createdAt) {
      transMap.set(key, valid);
    }
  }

  // glosses 校验与备份内去重
  const glossMap = new Map<string, GlossRecord>();
  for (const item of rawGlosses) {
    const valid = validateGlossRecord(item);
    if (!valid) {
      discardedCount++;
      continue;
    }
    const key = `${valid.lemma}\0${valid.sentenceHash}\0${valid.model}\0${valid.targetLang}`;
    const existing = glossMap.get(key);
    if (!existing || valid.createdAt > existing.createdAt) {
      glossMap.set(key, valid);
    }
  }

  const readerSettings = validateReaderSettings(safeGet(rawData, 'readerSettings'));

  const vocab = Array.from(vocabMap.values());
  const progress = Array.from(progressMap.values());
  const translations = Array.from(transMap.values());
  const glosses = Array.from(glossMap.values());
  const booksMeta = Array.from(booksMetaMap.values());

  // 对比当前设备已导入的书籍，找出缺失书名
  const localBooks = await db.books.toArray();
  const localBookIds = new Set(localBooks.map((b) => b.id));
  const missingBooks: Array<{ id: string; title: string }> = [];
  for (const p of progress) {
    if (!localBookIds.has(p.bookId)) {
      const meta = booksMetaMap.get(p.bookId);
      missingBooks.push({ id: p.bookId, title: meta?.title ?? p.bookId });
    }
  }

  const savedVocabCount = vocab.filter((v) => v.saved === true && !v.mastered).length;
  const masteredCount = vocab.filter((v) => v.mastered).length;

  return {
    data: {
      exportedAt,
      booksMeta,
      readerSettings,
      vocab,
      progress,
      translations,
      glosses,
      discardedCount,
    },
    savedVocabCount,
    masteredCount,
    progressCount: progress.length,
    translationsCount: translations.length,
    glossesCount: glosses.length,
    hasReaderSettings: readerSettings !== null,
    missingBooks,
    discardedCount,
  };
}

/* ------------------------------------------------------------------ */
/* 分表事务合并写入（每批 500 条，单表失败仅回滚该表）                    */
/* ------------------------------------------------------------------ */

export async function importBackup(
  data: ParsedBackupData,
  options: {
    restoreReaderSettings: boolean;
    onProgress?: (message: string) => void;
  },
): Promise<ImportBackupResult> {
  const { restoreReaderSettings, onProgress } = options;

  const result: ImportBackupResult = {
    vocab: { added: 0, updated: 0, skipped: 0 },
    progress: { added: 0, updated: 0, skipped: 0 },
    translations: { added: 0, updated: 0, skipped: 0 },
    glosses: { added: 0, updated: 0, skipped: 0 },
    readerSettingsApplied: false,
    discardedCount: data.discardedCount,
  };

  // 1. vocab：按 word (lemma) 合并，两边都有以 updatedAt 较新的一条整体为准
  if (data.vocab.length > 0) {
    try {
      const stats = { added: 0, updated: 0, skipped: 0 };
      await db.transaction('rw', db.vocab, async () => {
        for (let i = 0; i < data.vocab.length; i += CHUNK_SIZE) {
          const chunk = data.vocab.slice(i, i + CHUNK_SIZE);
          const existing = await db.vocab.bulkGet(chunk.map((v) => v.word));
          const toPut: VocabEntry[] = [];

          for (let j = 0; j < chunk.length; j++) {
            const incoming = chunk[j];
            const local = existing[j];
            if (!local) {
              toPut.push(incoming);
              stats.added++;
            } else if (incoming.updatedAt > local.updatedAt) {
              toPut.push(incoming);
              stats.updated++;
            } else {
              stats.skipped++;
            }
          }

          if (toPut.length > 0) {
            await db.vocab.bulkPut(toPut);
          }
          onProgress?.(
            `正在导入生词本 ${Math.min(i + chunk.length, data.vocab.length)} / ${data.vocab.length}…`,
          );
        }
      });
      result.vocab = stats;
    } catch (err) {
      result.vocab.error = err instanceof Error ? err.message : String(err);
    }
  }

  // 2. progress：按 bookId 合并，以 updatedAt 较新的为准
  if (data.progress.length > 0) {
    try {
      const stats = { added: 0, updated: 0, skipped: 0 };
      await db.transaction('rw', db.progress, async () => {
        for (let i = 0; i < data.progress.length; i += CHUNK_SIZE) {
          const chunk = data.progress.slice(i, i + CHUNK_SIZE);
          const existing = await db.progress.bulkGet(chunk.map((p) => p.bookId));
          const toPut: Progress[] = [];

          for (let j = 0; j < chunk.length; j++) {
            const incoming = chunk[j];
            const local = existing[j];
            if (!local) {
              toPut.push(incoming);
              stats.added++;
            } else if (incoming.updatedAt > local.updatedAt) {
              toPut.push(incoming);
              stats.updated++;
            } else {
              stats.skipped++;
            }
          }

          if (toPut.length > 0) {
            await db.progress.bulkPut(toPut);
          }
          onProgress?.(
            `正在导入阅读进度 ${Math.min(i + chunk.length, data.progress.length)} / ${data.progress.length}…`,
          );
        }
      });
      result.progress = stats;
    } catch (err) {
      result.progress.error = err instanceof Error ? err.message : String(err);
    }
  }

  // 3. translations：本地没有的才写入，已有保持不变
  if (data.translations.length > 0) {
    try {
      const stats = { added: 0, updated: 0, skipped: 0 };
      await db.transaction('rw', db.translations, async () => {
        for (let i = 0; i < data.translations.length; i += CHUNK_SIZE) {
          const chunk = data.translations.slice(i, i + CHUNK_SIZE);
          const keys: Array<[string, string, string]> = chunk.map((t) => [
            t.paragraphHash,
            t.targetLang,
            t.model,
          ]);
          const existing = await db.translations.bulkGet(keys);
          const toPut: TranslationRecord[] = [];

          for (let j = 0; j < chunk.length; j++) {
            if (!existing[j]) {
              toPut.push(chunk[j]);
              stats.added++;
            } else {
              stats.skipped++;
            }
          }

          if (toPut.length > 0) {
            await db.translations.bulkPut(toPut);
          }
          onProgress?.(
            `正在导入翻译缓存 ${Math.min(i + chunk.length, data.translations.length)} / ${data.translations.length}…`,
          );
        }
      });
      result.translations = stats;
    } catch (err) {
      result.translations.error = err instanceof Error ? err.message : String(err);
    }
  }

  // 4. glosses：本地没有的才写入，已有保持不变
  if (data.glosses.length > 0) {
    try {
      const stats = { added: 0, updated: 0, skipped: 0 };
      await db.transaction('rw', db.glosses, async () => {
        for (let i = 0; i < data.glosses.length; i += CHUNK_SIZE) {
          const chunk = data.glosses.slice(i, i + CHUNK_SIZE);
          const keys: Array<[string, string, string, string]> = chunk.map((g) => [
            g.lemma,
            g.sentenceHash,
            g.model,
            g.targetLang,
          ]);
          const existing = await db.glosses.bulkGet(keys);
          const toPut: GlossRecord[] = [];

          for (let j = 0; j < chunk.length; j++) {
            if (!existing[j]) {
              toPut.push(chunk[j]);
              stats.added++;
            } else {
              stats.skipped++;
            }
          }

          if (toPut.length > 0) {
            await db.glosses.bulkPut(toPut);
          }
          onProgress?.(
            `正在导入释义缓存 ${Math.min(i + chunk.length, data.glosses.length)} / ${data.glosses.length}…`,
          );
        }
      });
      result.glosses = stats;
    } catch (err) {
      result.glosses.error = err instanceof Error ? err.message : String(err);
    }
  }

  // 5. 可选恢复外观设置（直接更新 Zustand persist store，即时生效）
  if (restoreReaderSettings && data.readerSettings) {
    useReaderSettings.getState().update(data.readerSettings);
    result.readerSettingsApplied = true;
  }

  // 6. 刷新已掌握词与标注内存缓存
  invalidateAnnotations();

  return result;
}
