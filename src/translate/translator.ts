import { db, getSetting } from '../core/db';
import type { Paragraph } from '../core/types';
import {
  chatCompletion,
  DeepSeekHttpError,
  DEFAULT_DEEPSEEK_MODEL,
  SETTING_DEEPSEEK_API_KEY,
  SETTING_DEEPSEEK_BASE_URL,
} from './deepseek';

export const DEFAULT_TARGET_LANG = '简体中文';

export type TranslatePriority = 'high' | 'low';

export interface TranslateOptions {
  targetLang?: string;
  model?: string;
  priority?: TranslatePriority;
  signal?: AbortSignal;
}

export type TranslatorStatus =
  | { state: 'ok' }
  | { state: 'blocked'; reason: string; statusCode?: number };

export type TranslatorStatusListener = (status: TranslatorStatus) => void;

const MAX_CONCURRENCY = 2;
const MAX_BATCH_SIZE = 8;
const MAX_BATCH_CHARS = 1500;
const FLUSH_DELAY_MS = 30;
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;

interface Waiter {
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface InflightEntry {
  dedupeKey: string;
  paragraph: Paragraph;
  targetLang: string;
  model: string;
  priority: TranslatePriority;
  state: 'checking' | 'pending' | 'running' | 'settled';
  waiters: Set<Waiter>;
}

const inflight = new Map<string, InflightEntry>();
const pending: InflightEntry[] = [];
const activeControllers = new Set<AbortController>();
const statusListeners = new Set<TranslatorStatusListener>();

let activeCount = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let cancelEpoch = 0;
let currentStatus: TranslatorStatus = { state: 'ok' };

function createAbortError(message = '翻译请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isRetryableError(err: unknown): boolean {
  return err instanceof DeepSeekHttpError && (err.status === 429 || err.status >= 500);
}

function isFatalError(err: unknown): err is DeepSeekHttpError {
  return err instanceof DeepSeekHttpError && (err.status === 401 || err.status === 402 || err.status === 403);
}

function makeDedupeKey(hash: string, targetLang: string, model: string): string {
  return `${hash}\0${targetLang}\0${model}`;
}

function notifyStatus(): void {
  for (const listener of statusListeners) {
    listener(currentStatus);
  }
}

export function getTranslatorStatus(): TranslatorStatus {
  return currentStatus;
}

export function subscribeTranslatorStatus(listener: TranslatorStatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function resetTranslator(): void {
  if (currentStatus.state === 'ok') return;
  currentStatus = { state: 'ok' };
  notifyStatus();
}

export function tripBreaker(statusCode: number, reason: string): void {
  currentStatus = { state: 'blocked', reason, statusCode };
  notifyStatus();

  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const err = new Error(reason);
  const queued = pending.splice(0, pending.length);
  for (const entry of queued) {
    rejectEntry(entry, err);
  }

  for (const controller of activeControllers) {
    controller.abort();
  }
}

export function shouldSkipTranslation(paragraph: Pick<Paragraph, 'html' | 'text'>): boolean {
  const text = paragraph.text.trim();
  if (!text) return true;
  const htmlLower = paragraph.html.trimStart().toLowerCase();
  if (htmlLower.startsWith('<pre') || htmlLower.startsWith('<table')) return true;
  if (!/[a-zA-Z]/.test(text)) return true;

  const cjkMatches = text.match(/[\u4e00-\u9fff]/g);
  if (cjkMatches && cjkMatches.length > 0) {
    const englishWords = text.match(/[a-zA-Z]+/g);
    if (!englishWords || cjkMatches.length >= englishWords.length) {
      return true;
    }
  }
  return false;
}

export async function getCachedTranslation(
  hash: string,
  targetLang = DEFAULT_TARGET_LANG,
  model = DEFAULT_DEEPSEEK_MODEL,
): Promise<string | undefined> {
  const record = await db.translations.get([hash, targetLang, model]);
  return record?.text;
}

export async function getCachedTranslations(
  hashes: string[],
  targetLang = DEFAULT_TARGET_LANG,
  model = DEFAULT_DEEPSEEK_MODEL,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (hashes.length === 0) return result;

  const uniqueHashes = Array.from(new Set(hashes));
  const keys: Array<[string, string, string]> = uniqueHashes.map((h) => [h, targetLang, model]);
  const records = await db.translations.bulkGet(keys);

  for (let i = 0; i < uniqueHashes.length; i++) {
    const record = records[i];
    if (record) {
      result.set(uniqueHashes[i], record.text);
    }
  }
  return result;
}

function resolveEntry(entry: InflightEntry, text: string): void {
  if (entry.state === 'settled') return;
  entry.state = 'settled';
  inflight.delete(entry.dedupeKey);
  const waiters = Array.from(entry.waiters);
  entry.waiters.clear();
  for (const w of waiters) {
    w.cleanup();
    w.resolve(text);
  }
}

function rejectEntry(entry: InflightEntry, err: unknown): void {
  if (entry.state === 'settled') return;
  entry.state = 'settled';
  inflight.delete(entry.dedupeKey);
  const waiters = Array.from(entry.waiters);
  entry.waiters.clear();
  for (const w of waiters) {
    w.cleanup();
    w.reject(err);
  }
}

function attachWaiter(entry: InflightEntry, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const onAbort = () => {
      entry.waiters.delete(waiter);
      waiter.cleanup();
      reject(createAbortError());

      // 若仍在等待队列且已无任何监听者，直接移出队列
      if (entry.waiters.size === 0 && entry.state === 'pending') {
        const idx = pending.indexOf(entry);
        if (idx !== -1) {
          pending.splice(idx, 1);
        }
        entry.state = 'settled';
        inflight.delete(entry.dedupeKey);
      }
      // 若已在途（running），不中止同批请求，返回后因 waiters 为空自动丢弃该段结果
    };

    const waiter: Waiter = {
      resolve,
      reject,
      cleanup: () => {
        signal?.removeEventListener('abort', onAbort);
      },
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    entry.waiters.add(waiter);
  });
}

function scheduleDrain(): void {
  if (currentStatus.state === 'blocked') return;
  if (pending.length >= MAX_BATCH_SIZE) {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    drain();
    return;
  }
  if (flushTimer === null) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      drain();
    }, FLUSH_DELAY_MS);
  }
}

function takeNextBatch(): InflightEntry[] {
  if (pending.length === 0) return [];

  // 优先从高优先级任务开始取批
  let firstIdx = pending.findIndex((item) => item.priority === 'high');
  if (firstIdx === -1) {
    firstIdx = 0;
  }

  const first = pending.splice(firstIdx, 1)[0];
  const batch: InflightEntry[] = [first];
  let totalChars = first.paragraph.text.length;

  let i = 0;
  while (i < pending.length && batch.length < MAX_BATCH_SIZE) {
    const candidate = pending[i];
    const samePriority = candidate.priority === first.priority;
    const sameConfig =
      candidate.targetLang === first.targetLang && candidate.model === first.model;
    const nextChars = totalChars + candidate.paragraph.text.length;

    if (samePriority && sameConfig && nextChars <= MAX_BATCH_CHARS) {
      pending.splice(i, 1);
      batch.push(candidate);
      totalChars = nextChars;
    } else {
      i++;
    }
  }

  return batch;
}

function drain(): void {
  if (currentStatus.state === 'blocked') return;

  while (activeCount < MAX_CONCURRENCY && pending.length > 0) {
    const batch = takeNextBatch();
    if (batch.length === 0) break;

    for (const entry of batch) {
      entry.state = 'running';
    }
    activeCount++;
    void executeBatch(batch).finally(() => {
      activeCount--;
      drain();
    });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callWithRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        throw createAbortError();
      }
      if (!isRetryableError(err) || attempt >= MAX_RETRIES) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 300);
      const delay = BASE_RETRY_DELAY_MS * 2 ** attempt + jitter;
      attempt++;
      await sleep(delay, signal);
    }
  }
}

function buildBatchMessages(texts: string[], targetLang: string) {
  return [
    {
      role: 'system' as const,
      content: [
        `你是一名专业文学与技术翻译。请将用户提供的 JSON 对象中 paragraphs 数组的每一段文本翻译为${targetLang}。`,
        '要求：',
        '1. 必须输出合法的 JSON 对象，格式严格为 {"translations": ["...", "..."]}。',
        '2. translations 数组长度必须与输入 paragraphs 数组长度完全一致，按原顺序一一对应。',
        '3. 译文自然流畅；专有名词、代码片段、数学公式保持原样；不要添加任何解释、注释或额外字段。',
      ].join('\n'),
    },
    {
      role: 'user' as const,
      content: JSON.stringify({ paragraphs: texts }),
    },
  ];
}

function buildSingleMessages(text: string, targetLang: string) {
  return [
    {
      role: 'system' as const,
      content: [
        `你是一名专业文学与技术翻译。请将用户提供的段落翻译为${targetLang}。`,
        '要求：译文自然流畅；专有名词、代码片段、数学公式保持原样；只输出译文本身，不要添加任何解释或引号。',
      ].join('\n'),
    },
    {
      role: 'user' as const,
      content: text,
    },
  ];
}

function parseBatchTranslations(raw: string, expectedCount: number): string[] | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as { translations?: unknown };
    if (!Array.isArray(parsed.translations) || parsed.translations.length !== expectedCount) {
      return null;
    }
    const result: string[] = [];
    for (const item of parsed.translations) {
      if (typeof item !== 'string' || !item.trim()) {
        return null;
      }
      result.push(item.trim());
    }
    return result;
  } catch {
    return null;
  }
}

async function saveTranslation(
  paragraphHash: string,
  targetLang: string,
  model: string,
  text: string,
): Promise<void> {
  await db.translations.put({
    paragraphHash,
    targetLang,
    model,
    text,
    createdAt: Date.now(),
  });
}

async function translateSingleEntry(
  entry: InflightEntry,
  apiKey: string,
  baseUrl: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (entry.waiters.size === 0) {
    entry.state = 'settled';
    inflight.delete(entry.dedupeKey);
    return;
  }
  if (currentStatus.state === 'blocked') {
    rejectEntry(entry, new Error(currentStatus.reason));
    return;
  }

  try {
    const maxTokens = Math.min(4096, Math.max(1024, Math.ceil(entry.paragraph.text.length * 2)));
    const raw = await callWithRetry(
      () =>
        chatCompletion({
          apiKey,
          baseUrl,
          model: entry.model,
          messages: buildSingleMessages(entry.paragraph.text, entry.targetLang),
          temperature: 0.3,
          maxTokens,
          signal,
        }),
      signal,
    );

    const translated = raw.trim();
    if (!translated) {
      throw new Error('模型返回了空译文');
    }

    if (entry.waiters.size === 0) {
      entry.state = 'settled';
      inflight.delete(entry.dedupeKey);
      return;
    }

    await saveTranslation(entry.paragraph.hash, entry.targetLang, entry.model, translated);
    resolveEntry(entry, translated);
  } catch (err) {
    if (isFatalError(err)) {
      tripBreaker(err.status, err.message);
    }
    rejectEntry(entry, err);
  }
}

async function executeBatch(batch: InflightEntry[]): Promise<void> {
  const controller = new AbortController();
  activeControllers.add(controller);

  try {
    if (currentStatus.state === 'blocked') {
      const err = new Error(currentStatus.reason);
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const [savedKey, savedBaseUrl] = await Promise.all([
      getSetting<string>(SETTING_DEEPSEEK_API_KEY),
      getSetting<string>(SETTING_DEEPSEEK_BASE_URL),
    ]);

    if (controller.signal.aborted) {
      const err = createAbortError();
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const apiKey = typeof savedKey === 'string' ? savedKey.trim() : '';
    const baseUrl = typeof savedBaseUrl === 'string' && savedBaseUrl.trim() ? savedBaseUrl.trim() : undefined;

    if (!apiKey) {
      const err = new Error('请先在设置中填写 DeepSeek API Key');
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const { targetLang, model } = batch[0];
    const texts = batch.map((item) => item.paragraph.text);
    const totalChars = texts.reduce((sum, t) => sum + t.length, 0);
    const maxTokens = Math.min(8192, Math.max(4096, Math.ceil(totalChars * 2)));

    let batchRaw: string;
    try {
      batchRaw = await callWithRetry(
        () =>
          chatCompletion({
            apiKey,
            baseUrl,
            model,
            messages: buildBatchMessages(texts, targetLang),
            temperature: 0.3,
            maxTokens,
            responseFormat: { type: 'json_object' },
            signal: controller.signal,
          }),
        controller.signal,
      );
    } catch (err) {
      if (isFatalError(err)) {
        tripBreaker(err.status, err.message);
      }
      for (const entry of batch) {
        rejectEntry(entry, err);
      }
      return;
    }

    const translations = parseBatchTranslations(batchRaw, batch.length);
    if (translations) {
      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i];
        const translated = translations[i];
        // 若该段所有调用者都已取消，丢弃结果，不影响同批其他段落
        if (entry.waiters.size === 0) {
          entry.state = 'settled';
          inflight.delete(entry.dedupeKey);
          continue;
        }
        await saveTranslation(entry.paragraph.hash, entry.targetLang, entry.model, translated);
        resolveEntry(entry, translated);
      }
      return;
    }

    // 返回空内容、JSON 解析失败或条数不一致：降级为逐段单独请求
    for (const entry of batch) {
      if (controller.signal.aborted) {
        rejectEntry(entry, createAbortError());
        continue;
      }
      await translateSingleEntry(entry, apiKey, baseUrl, controller.signal);
    }
  } finally {
    activeControllers.delete(controller);
  }
}

export function requestTranslation(
  paragraph: Paragraph,
  options: TranslateOptions = {},
): Promise<string> {
  if (shouldSkipTranslation(paragraph)) {
    return Promise.resolve('');
  }

  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (currentStatus.state === 'blocked') {
    return Promise.reject(new Error(currentStatus.reason));
  }

  const targetLang = options.targetLang?.trim() || DEFAULT_TARGET_LANG;
  const model = options.model?.trim() || DEFAULT_DEEPSEEK_MODEL;
  const priority: TranslatePriority = options.priority ?? 'low';
  const dedupeKey = makeDedupeKey(paragraph.hash, targetLang, model);

  const existing = inflight.get(dedupeKey);
  if (existing) {
    // 已有相同段落在途或排队，复用同一任务；若有高优先级调用则提升优先级
    if (priority === 'high' && existing.state === 'pending' && existing.priority === 'low') {
      existing.priority = 'high';
    }
    return attachWaiter(existing, options.signal);
  }

  const entry: InflightEntry = {
    dedupeKey,
    paragraph,
    targetLang,
    model,
    priority,
    state: 'checking',
    waiters: new Set(),
  };

  inflight.set(dedupeKey, entry);
  const promise = attachWaiter(entry, options.signal);
  const myEpoch = cancelEpoch;

  void (async () => {
    try {
      const cached = await getCachedTranslation(paragraph.hash, targetLang, model);
      if (entry.state === 'settled' || myEpoch !== cancelEpoch) return;

      if (cached !== undefined) {
        resolveEntry(entry, cached);
        return;
      }

      if (entry.waiters.size === 0) {
        entry.state = 'settled';
        inflight.delete(dedupeKey);
        return;
      }

      const status = getTranslatorStatus();
      if (status.state === 'blocked') {
        rejectEntry(entry, new Error(status.reason));
        return;
      }

      entry.state = 'pending';
      pending.push(entry);
      scheduleDrain();
    } catch (err) {
      rejectEntry(entry, err);
    }
  })();

  return promise;
}

export function cancelAllTranslations(): void {
  cancelEpoch++;

  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const abortErr = createAbortError();

  const queued = pending.splice(0, pending.length);
  for (const entry of queued) {
    rejectEntry(entry, abortErr);
  }

  for (const entry of Array.from(inflight.values())) {
    if (entry.state === 'checking') {
      rejectEntry(entry, abortErr);
    }
  }

  for (const controller of activeControllers) {
    controller.abort();
  }
  activeControllers.clear();
}
