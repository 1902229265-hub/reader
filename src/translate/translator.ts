import { db, getSetting } from '../core/db';
import type { Paragraph } from '../core/types';
import type {
  ActiveTranslationProvider,
  TranslationProvider,
} from '../reader/useReaderSettings';
import {
  chatCompletion,
  DeepSeekHttpError,
  DEFAULT_DEEPSEEK_MODEL,
  SETTING_DEEPSEEK_API_KEY,
  SETTING_DEEPSEEK_BASE_URL,
} from './deepseek';
import {
  FreeTranslateHttpError,
  translateWithGoogle,
} from './freeProviders';

export const DEFAULT_TARGET_LANG = '简体中文';
export const GOOGLE_MODEL_KEY = 'google-free';

export type TranslatePriority = 'high' | 'low';

export interface TranslateOptions {
  provider?: TranslationProvider;
  targetLang?: string;
  model?: string;
  priority?: TranslatePriority;
  signal?: AbortSignal;
}

export function getModelForProvider(
  provider: ActiveTranslationProvider,
  customModel?: string,
): string {
  if (provider === 'google') return GOOGLE_MODEL_KEY;
  return customModel?.trim() || DEFAULT_DEEPSEEK_MODEL;
}

export type TranslatorStatus =
  | { state: 'ok' }
  | { state: 'blocked'; reason: string; statusCode?: number };

export type TranslatorStatusListener = (
  status: TranslatorStatus,
  provider: ActiveTranslationProvider,
) => void;

const MAX_CONCURRENCY = 2;
const MAX_FREE_CONCURRENCY = 1;
const FREE_REQUEST_INTERVAL_MS = 200;
const MAX_BATCH_SIZE = 8;
const MAX_BATCH_CHARS = 1500;
const FLUSH_DELAY_MS = 30;
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;
const MAX_CONSECUTIVE_FAILURES = 3;

export interface TranslatorTestDeps {
  getSetting?: <T>(key: string) => Promise<T | undefined>;
  getCachedTranslation?: (
    hash: string,
    targetLang: string,
    model: string,
  ) => Promise<string | undefined>;
  getCachedTranslations?: (
    hashes: string[],
    targetLang: string,
    model: string,
  ) => Promise<Map<string, string>>;
  saveTranslation?: (
    paragraphHash: string,
    targetLang: string,
    model: string,
    text: string,
  ) => Promise<void>;
  retryDelayMs?: number;
}

let testDeps: TranslatorTestDeps | null = null;

/** 仅用于隔离行为测试注入模拟存储与重试延迟 */
export function setTranslatorDepsForTests(deps: TranslatorTestDeps | null): void {
  testDeps = deps;
}

function isFreePresetAi(model: string, baseUrl?: string): boolean {
  if (model.toLowerCase().includes('flash')) return true;
  const lower = (baseUrl ?? '').toLowerCase();
  return lower.includes('open.bigmodel.cn') || lower.includes('api.siliconflow.cn');
}

interface Waiter {
  resolve: (text: string) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface InflightEntry {
  dedupeKey: string;
  paragraph: Paragraph;
  provider: ActiveTranslationProvider;
  targetLang: string;
  model: string;
  priority: TranslatePriority;
  state: 'checking' | 'pending' | 'running' | 'settled';
  waiters: Set<Waiter>;
}

interface EngineBreakerState {
  status: TranslatorStatus;
  consecutiveFailures: number;
  lastSwitchResetAt: number;
}

const inflight = new Map<string, InflightEntry>();
const pending: InflightEntry[] = [];
const activeControllers = new Map<AbortController, ActiveTranslationProvider>();
const statusListeners = new Set<TranslatorStatusListener>();

const engineBreakers: Record<ActiveTranslationProvider, EngineBreakerState> = {
  google: { status: { state: 'ok' }, consecutiveFailures: 0, lastSwitchResetAt: 0 },
  ai: { status: { state: 'ok' }, consecutiveFailures: 0, lastSwitchResetAt: 0 },
};

let activeCount = 0;
let activeFreeCount = 0;
let lastFreeRequestAt = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let cancelEpoch = 0;

function createAbortError(message = '翻译请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof DeepSeekHttpError || err instanceof FreeTranslateHttpError) {
    return err.status === 429 || err.status >= 500;
  }
  return false;
}

function isFatalError(err: unknown): err is DeepSeekHttpError {
  return err instanceof DeepSeekHttpError && (err.status === 401 || err.status === 402 || err.status === 403);
}

function makeDedupeKey(hash: string, targetLang: string, model: string): string {
  return `${hash}\0${targetLang}\0${model}`;
}

function notifyStatus(provider: ActiveTranslationProvider): void {
  const status = engineBreakers[provider].status;
  for (const listener of statusListeners) {
    listener(status, provider);
  }
}

export function getTranslatorStatus(
  provider: ActiveTranslationProvider = 'ai',
): TranslatorStatus {
  return engineBreakers[provider].status;
}

export function subscribeTranslatorStatus(listener: TranslatorStatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function resetTranslator(
  provider?: ActiveTranslationProvider,
  options?: { cooldownMs?: number },
): boolean {
  const targets: ActiveTranslationProvider[] = provider ? [provider] : ['google', 'ai'];
  const cooldownMs = options?.cooldownMs ?? 0;
  const now = Date.now();
  let didReset = false;

  for (const target of targets) {
    const breaker = engineBreakers[target];
    if (cooldownMs > 0 && breaker.lastSwitchResetAt > 0 && now - breaker.lastSwitchResetAt < cooldownMs) {
      continue;
    }
    breaker.lastSwitchResetAt = cooldownMs > 0 ? now : 0;
    breaker.consecutiveFailures = 0;
    didReset = true;
    if (breaker.status.state !== 'ok') {
      breaker.status = { state: 'ok' };
      notifyStatus(target);
    }
  }
  return didReset;
}

export function getConsecutiveFailuresForTests(
  provider: ActiveTranslationProvider = 'ai',
): number {
  return engineBreakers[provider].consecutiveFailures;
}

export function recordEngineSuccess(provider: ActiveTranslationProvider): void {
  engineBreakers[provider].consecutiveFailures = 0;
}

function recordSuccess(provider: ActiveTranslationProvider): void {
  recordEngineSuccess(provider);
}

function isCountableServiceFailure(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof DeepSeekHttpError) {
    return err.status === 429 || err.status >= 500;
  }
  if (err instanceof FreeTranslateHttpError) {
    return err.status === 429 || err.status >= 500;
  }
  if (err instanceof Error) {
    const msg = err.message;
    // 仅统计网络/超时/服务不可用类别失败，不将用户取消计入
    return (
      msg.includes('超时') ||
      msg.includes('网络') ||
      msg.includes('无法连接') ||
      msg.includes('暂时不可用') ||
      msg.includes('当前翻译服务不可用') ||
      msg.includes('读取服务商响应失败')
    );
  }
  return false;
}

function recordFailureAndMaybeTrip(err: unknown, provider: ActiveTranslationProvider): void {
  if (isAbortError(err)) return;
  if (provider === 'ai' && isFatalError(err)) {
    tripBreaker(err.status, err.message, 'ai');
    return;
  }
  if (
    provider === 'google' &&
    err instanceof FreeTranslateHttpError &&
    (err.status === 401 || err.status === 403 || err.status === 404 || err.status === 429)
  ) {
    tripBreaker(err.status, err.message, 'google');
    return;
  }
  if (!isCountableServiceFailure(err)) return;

  const breaker = engineBreakers[provider];
  breaker.consecutiveFailures++;
  if (breaker.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    const reason = err instanceof Error ? err.message : '连续多次请求失败，已暂停翻译';
    const statusCode =
      err instanceof DeepSeekHttpError || err instanceof FreeTranslateHttpError ? err.status : 0;
    tripBreaker(statusCode, reason, provider);
  }
}

export function recordEngineFailure(err: unknown, provider: ActiveTranslationProvider): void {
  recordFailureAndMaybeTrip(err, provider);
}

export function tripBreaker(
  statusCode: number,
  reason: string,
  provider: ActiveTranslationProvider = 'ai',
): void {
  engineBreakers[provider].status = { state: 'blocked', reason, statusCode };
  notifyStatus(provider);

  const err = new Error(reason);
  // 仅清理该引擎排队中的条目与在途请求，绝不影响另一引擎
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].provider === provider) {
      const [removed] = pending.splice(i, 1);
      rejectEntry(removed, err);
    }
  }

  for (const [controller, ctrlProvider] of Array.from(activeControllers.entries())) {
    if (ctrlProvider === provider) {
      controller.abort();
    }
  }
}

const TABLE_ROOT_RE = /^<(?:table|thead|tbody|tfoot|tr|td|th)\b/i;
const CAPTION_ROOT_RE = /^<(?:figcaption|caption)\b/i;
const TABLE_ANY_RE = /<table\b/i;
const PRE_ANY_RE = /<pre\b/i;
const CODE_BLOCK_RE = /<code\b[^>]*>[\s\S]*?<\/code>/gi;
const HTML_TAG_RE = /<[^>]+>/g;

/** 判断段落 HTML 是否为独立代码行/代码段（整段有效文本几乎全被 <code> 包裹，排除含行内 code 的正文） */
function isStandaloneCodeBlock(html: string): boolean {
  if (!/<code\b/i.test(html)) return false;
  const outsideCode = html
    .replace(CODE_BLOCK_RE, ' ')
    .replace(HTML_TAG_RE, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, '');
  if (!outsideCode) return true;
  // 若 <code> 外部仍包含完整英文词或中文字符，说明是夹杂行内代码的正常正文，必须保留翻译
  if (/[a-zA-Z]{2,}|[\u4e00-\u9fff]/.test(outsideCode)) {
    return false;
  }
  // 外部仅剩极短符号（如提示符 $ / > 或结尾标点）视为独立代码段
  return outsideCode.length <= 3;
}

export function shouldSkipTranslation(paragraph: Pick<Paragraph, 'html' | 'text'>): boolean {
  const text = paragraph.text.trim();
  if (!text) return true;

  const html = paragraph.html.trim();
  const isCaption = CAPTION_ROOT_RE.test(html);

  if (!isCaption) {
    // 1. 表格元素（顶层表格标签，或包含 <table> 的容器块）
    if (TABLE_ROOT_RE.test(html) || TABLE_ANY_RE.test(html)) {
      return true;
    }
    // 2. 代码块元素（<pre>、包含 <pre> 的独立代码容器、或整段被 <code> 包裹的代码行）
    if (PRE_ANY_RE.test(html) || isStandaloneCodeBlock(html)) {
      return true;
    }
  }

  // 3. 仅包含数字、标点、公式符号或 U+FFFD 占位符，不含完整英文词（≥2 字母）的无语义块
  const cleanedText = text.replace(/\uFFFD/g, '').trim();
  if (!cleanedText || !/[a-zA-Z]{2,}/.test(cleanedText)) {
    return true;
  }

  // 4. 已以中文为主的段落无需再译
  const cjkMatches = cleanedText.match(/[\u4e00-\u9fff]/g);
  if (cjkMatches && cjkMatches.length > 0) {
    const englishWords = cleanedText.match(/[a-zA-Z]+/g);
    if (!englishWords || cjkMatches.length >= englishWords.length) {
      return true;
    }
  }
  return false;
}

export function isTranslatableBlock(paragraph: Pick<Paragraph, 'html' | 'text'>): boolean {
  return !shouldSkipTranslation(paragraph);
}

export async function getCachedTranslation(
  hash: string,
  targetLang = DEFAULT_TARGET_LANG,
  model = DEFAULT_DEEPSEEK_MODEL,
): Promise<string | undefined> {
  if (testDeps?.getCachedTranslation) {
    return testDeps.getCachedTranslation(hash, targetLang, model);
  }
  const record = await db.translations.get([hash, targetLang, model]);
  return record?.text;
}

export async function getCachedTranslations(
  hashes: string[],
  targetLang = DEFAULT_TARGET_LANG,
  model = DEFAULT_DEEPSEEK_MODEL,
): Promise<Map<string, string>> {
  if (testDeps?.getCachedTranslations) {
    return testDeps.getCachedTranslations(hashes, targetLang, model);
  }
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

function canRunEntry(item: InflightEntry): boolean {
  if (engineBreakers[item.provider].status.state === 'blocked') return false;
  if (item.provider !== 'ai' && activeFreeCount >= MAX_FREE_CONCURRENCY) return false;
  return true;
}

function takeNextBatch(): InflightEntry[] {
  if (pending.length === 0) return [];

  // 优先从高优先级且未熔断的任务开始取批
  let firstIdx = pending.findIndex((item) => item.priority === 'high' && canRunEntry(item));
  if (firstIdx === -1) {
    firstIdx = pending.findIndex((item) => canRunEntry(item));
  }
  if (firstIdx === -1) return [];

  const first = pending.splice(firstIdx, 1)[0];
  if (first.provider !== 'ai') {
    return [first];
  }

  const batch: InflightEntry[] = [first];
  let totalChars = first.paragraph.text.length;

  let i = 0;
  while (i < pending.length && batch.length < MAX_BATCH_SIZE) {
    const candidate = pending[i];
    const samePriority = candidate.priority === first.priority;
    const sameConfig =
      candidate.provider === first.provider &&
      candidate.targetLang === first.targetLang &&
      candidate.model === first.model;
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
  while (activeCount < MAX_CONCURRENCY && pending.length > 0) {
    const batch = takeNextBatch();
    if (batch.length === 0) break;

    const isFree = batch[0].provider !== 'ai';
    for (const entry of batch) {
      entry.state = 'running';
    }
    activeCount++;
    if (isFree) {
      activeFreeCount++;
    }

    const runner = isFree ? executeFreeEntry(batch[0]) : executeBatch(batch);
    void runner.finally(() => {
      activeCount--;
      if (isFree) {
        activeFreeCount--;
      }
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
      const baseDelay = testDeps?.retryDelayMs ?? BASE_RETRY_DELAY_MS;
      const jitter = baseDelay > 0 ? Math.floor(Math.random() * Math.min(300, baseDelay)) : 0;
      const delay = baseDelay * 2 ** attempt + jitter;
      attempt++;
      if (delay > 0) {
        await sleep(delay, signal);
      }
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
  if (testDeps?.saveTranslation) {
    await testDeps.saveTranslation(paragraphHash, targetLang, model, text);
    return;
  }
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
  const status = engineBreakers[entry.provider].status;
  if (status.state === 'blocked') {
    rejectEntry(entry, new Error(status.reason));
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
    recordSuccess(entry.provider);
    resolveEntry(entry, translated);
  } catch (err) {
    recordFailureAndMaybeTrip(err, entry.provider);
    rejectEntry(entry, err);
  }
}

async function executeFreeEntry(entry: InflightEntry): Promise<void> {
  const controller = new AbortController();
  activeControllers.set(controller, entry.provider);

  try {
    if (entry.waiters.size === 0) {
      entry.state = 'settled';
      inflight.delete(entry.dedupeKey);
      return;
    }
    const status = engineBreakers[entry.provider].status;
    if (status.state === 'blocked') {
      rejectEntry(entry, new Error(status.reason));
      return;
    }

    // 免费接口防限流：确保相邻请求间隔至少 200ms
    const elapsed = Date.now() - lastFreeRequestAt;
    if (lastFreeRequestAt > 0 && elapsed < FREE_REQUEST_INTERVAL_MS) {
      await sleep(FREE_REQUEST_INTERVAL_MS - elapsed, controller.signal);
    }

    if (entry.waiters.size === 0) {
      entry.state = 'settled';
      inflight.delete(entry.dedupeKey);
      return;
    }

    lastFreeRequestAt = Date.now();
    const translated = await callWithRetry(
      () => translateWithGoogle(entry.paragraph.text, controller.signal),
      controller.signal,
    );

    if (entry.waiters.size === 0) {
      entry.state = 'settled';
      inflight.delete(entry.dedupeKey);
      return;
    }

    await saveTranslation(entry.paragraph.hash, entry.targetLang, entry.model, translated);
    recordSuccess(entry.provider);
    resolveEntry(entry, translated);
  } catch (err) {
    recordFailureAndMaybeTrip(err, entry.provider);
    rejectEntry(entry, err);
  } finally {
    if (entry.state !== 'settled') {
      rejectEntry(entry, new Error('翻译任务异常中止'));
    }
    activeControllers.delete(controller);
  }
}

async function executeBatch(batch: InflightEntry[]): Promise<void> {
  const controller = new AbortController();
  activeControllers.set(controller, 'ai');

  try {
    const status = engineBreakers.ai.status;
    if (status.state === 'blocked') {
      const err = new Error(status.reason);
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const readSetting = testDeps?.getSetting ?? getSetting;
    const [savedKey, savedBaseUrl] = await Promise.all([
      readSetting<string>(SETTING_DEEPSEEK_API_KEY),
      readSetting<string>(SETTING_DEEPSEEK_BASE_URL),
    ]);

    if (controller.signal.aborted) {
      const err = createAbortError();
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const apiKey = typeof savedKey === 'string' ? savedKey.trim() : '';
    const baseUrl = typeof savedBaseUrl === 'string' && savedBaseUrl.trim() ? savedBaseUrl.trim() : undefined;

    if (!apiKey) {
      const err = new Error('请先在设置中填写 API Key');
      for (const entry of batch) rejectEntry(entry, err);
      return;
    }

    const { targetLang, model } = batch[0];
    if (isFreePresetAi(model, baseUrl)) {
      const elapsed = Date.now() - lastFreeRequestAt;
      if (lastFreeRequestAt > 0 && elapsed < FREE_REQUEST_INTERVAL_MS) {
        await sleep(FREE_REQUEST_INTERVAL_MS - elapsed, controller.signal);
      }
      lastFreeRequestAt = Date.now();
    }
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
      recordFailureAndMaybeTrip(err, 'ai');
      for (const entry of batch) {
        rejectEntry(entry, err);
      }
      return;
    }

    const translations = parseBatchTranslations(batchRaw, batch.length);
    if (translations) {
      recordSuccess('ai');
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
  } catch (err) {
    // 统一兜底：读取设置或写入缓存抛错时，保证结算全部未完成等待者，防止界面卡死
    for (const entry of batch) {
      if (entry.state !== 'settled') {
        rejectEntry(entry, err);
      }
    }
  } finally {
    for (const entry of batch) {
      if (entry.state !== 'settled') {
        rejectEntry(entry, new Error('翻译任务异常中止'));
      }
    }
    activeControllers.delete(controller);
  }
}

export function requestTranslation(
  paragraph: Paragraph,
  options: TranslateOptions = {},
): Promise<string> {
  if (options.provider === 'none') {
    return Promise.resolve('');
  }

  if (shouldSkipTranslation(paragraph)) {
    return Promise.resolve('');
  }

  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const provider: ActiveTranslationProvider = options.provider ?? 'ai';
  const status = engineBreakers[provider].status;
  if (status.state === 'blocked') {
    return Promise.reject(new Error(status.reason));
  }

  const targetLang = options.targetLang?.trim() || DEFAULT_TARGET_LANG;
  const model = getModelForProvider(provider, options.model);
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
    provider,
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

      const curStatus = getTranslatorStatus(provider);
      if (curStatus.state === 'blocked') {
        rejectEntry(entry, new Error(curStatus.reason));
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

  for (const controller of activeControllers.keys()) {
    controller.abort();
  }
  activeControllers.clear();
}
