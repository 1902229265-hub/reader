import { useCallback, useSyncExternalStore } from 'react';
import { db } from '../core/db';
import type { Paragraph } from '../core/types';
import type { TranslationProvider } from '../reader/useReaderSettings';
import { DEFAULT_DEEPSEEK_MODEL } from '../translate/deepseek';
import {
  DEFAULT_TARGET_LANG,
  getTranslatorStatus,
  GOOGLE_MODEL_KEY,
  subscribeTranslatorStatus,
  type TranslatePriority,
} from '../translate/translator';
import { shouldSkipVocabParagraph, type VocabLevel } from './annotate';
import {
  cancelAllGlosses,
  GOOGLE_WORD_ONLY_SENTENCE_HASH,
  hashSentence,
  isMidSentenceProperNoun,
  requestGlosses,
  type GlossResult,
} from './glossary';
import {
  buildAnnotatedHtml,
  extractDomText,
  extractParagraphTargets,
  type AnnotatedWordInfo,
} from './htmlAnnotate';
import { getKnownLemmas } from './vocabStore';
import { loadWordlist } from './wordlist';

export type ParagraphAnnotationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; html: string | null; words: ReadonlyMap<string, AnnotatedWordInfo> | null };

const IDLE_STATE: ParagraphAnnotationState = { status: 'idle' };
const LOADING_STATE: ParagraphAnnotationState = { status: 'loading' };
const DONE_EMPTY_STATE: ParagraphAnnotationState = { status: 'done', html: null, words: null };

const FAILURE_COOLDOWN_MS = 30_000;
const MAX_GOOGLE_NEW_WORDS_PER_PASS = 8;

interface ActiveAnnotationRequest {
  controller: AbortController;
  priority: TranslatePriority;
  requestId: number;
}

const states = new Map<string, ParagraphAnnotationState>();
const listeners = new Map<string, Set<() => void>>();
const activeRequests = new Map<string, ActiveAnnotationRequest>();
const cooldownUntil = new Map<string, number>();
const invalidationListeners = new Set<() => void>();

let sessionEpoch = 0;
let nextRequestId = 1;
let activeAnnotationProvider: TranslationProvider = 'none';

let cachedKnownLemmas: Set<string> | null = null;
let knownLemmasPromise: Promise<Set<string>> | null = null;

export function getActiveAnnotationEngineKey(
  provider: TranslationProvider = activeAnnotationProvider,
): string {
  if (provider === 'google') return GOOGLE_MODEL_KEY;
  if (provider === 'ai') return DEFAULT_DEEPSEEK_MODEL;
  return 'none';
}

export function setActiveAnnotationProvider(provider: TranslationProvider): boolean {
  if (activeAnnotationProvider === provider) return false;
  activeAnnotationProvider = provider;
  sessionEpoch++;
  for (const [key, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(key);
  }
  cancelAllGlosses();
  cooldownUntil.clear();
  return true;
}

function makeConfigSuffix(
  level: VocabLevel,
  customFreqThreshold: number,
  engineKey: string,
): string {
  return `${level}\0${level === 'custom' ? customFreqThreshold : 0}\0${engineKey}`;
}

export function makeAnnotationKey(
  hash: string,
  level: VocabLevel,
  customFreqThreshold: number,
  engineKey: string = getActiveAnnotationEngineKey(),
): string {
  return `${hash}\0${makeConfigSuffix(level, customFreqThreshold, engineKey)}`;
}

export function getAnnotationStateForTests(
  hash: string,
  level: VocabLevel,
  customFreqThreshold: number,
  engineKey?: string,
): ParagraphAnnotationState {
  const key = makeAnnotationKey(hash, level, customFreqThreshold, engineKey);
  return states.get(key) ?? IDLE_STATE;
}

function notify(key: string): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const fn of set) {
    fn();
  }
}

function setState(key: string, next: ParagraphAnnotationState): void {
  const prev = states.get(key);
  if (prev === next) return;
  if (next === IDLE_STATE) {
    states.delete(key);
  } else {
    states.set(key, next);
  }
  notify(key);
}

function loadKnownLemmasCached(): Promise<Set<string>> {
  if (cachedKnownLemmas) return Promise.resolve(cachedKnownLemmas);
  if (!knownLemmasPromise) {
    knownLemmasPromise = getKnownLemmas()
      .then((set) => {
        cachedKnownLemmas = set;
        return set;
      })
      .finally(() => {
        knownLemmasPromise = null;
      });
  }
  return knownLemmasPromise;
}

// 仅当当前激活引擎熔断时，中止在途注释请求并复位 loading 状态
subscribeTranslatorStatus((status, provider) => {
  if (status.state !== 'blocked' || provider !== activeAnnotationProvider) return;
  for (const [key, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(key);
  }
  for (const [key, st] of Array.from(states.entries())) {
    if (st.status === 'loading') {
      setState(key, IDLE_STATE);
    }
  }
});

export function subscribeAnnotationsInvalidated(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export function useParagraphAnnotation(
  hash: string,
  level: VocabLevel,
  customFreqThreshold: number,
  engineKey?: string,
): ParagraphAnnotationState {
  const key = makeAnnotationKey(hash, level, customFreqThreshold, engineKey);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(onStoreChange);
      return () => {
        const current = listeners.get(key);
        if (!current) return;
        current.delete(onStoreChange);
        if (current.size === 0) {
          listeners.delete(key);
        }
      };
    },
    [key],
  );

  const getSnapshot = useCallback((): ParagraphAnnotationState => {
    return states.get(key) ?? IDLE_STATE;
  }, [key]);

  return useSyncExternalStore(subscribe, getSnapshot);
}

/** O(1) 反查某段已标注生词的详细信息（不发网络请求、不重新筛词） */
export function getParagraphAnnotatedWord(
  hash: string,
  lemma: string,
  level: VocabLevel,
  customFreqThreshold: number,
): AnnotatedWordInfo | null {
  const key = makeAnnotationKey(hash, level, customFreqThreshold);
  const st = states.get(key);
  if (!st || st.status !== 'done' || !st.words) return null;
  return st.words.get(lemma.toLowerCase()) ?? null;
}

export function requestParagraphAnnotation(
  paragraph: Paragraph,
  priority: TranslatePriority,
  level: VocabLevel,
  customFreqThreshold: number,
): void {
  const provider = activeAnnotationProvider;
  if (provider === 'none') return;
  if (getTranslatorStatus(provider).state === 'blocked') return;

  const engineKey = getActiveAnnotationEngineKey(provider);
  const key = makeAnnotationKey(paragraph.hash, level, customFreqThreshold, engineKey);
  const current = states.get(key);
  if (current?.status === 'done') return;

  if (shouldSkipVocabParagraph(paragraph.html)) {
    setState(key, DONE_EMPTY_STATE);
    return;
  }

  // 失败冷却期（30s 内不再重试）
  const blockedUntil = cooldownUntil.get(key);
  if (blockedUntil !== undefined) {
    if (Date.now() < blockedUntil) return;
    cooldownUntil.delete(key);
  }

  const existingReq = activeRequests.get(key);
  if (existingReq) {
    if (priority === 'high' && existingReq.priority === 'low') {
      existingReq.priority = 'high';
    }
    return;
  }

  const controller = new AbortController();
  const myEpoch = sessionEpoch;
  const myReqId = nextRequestId++;
  activeRequests.set(key, { controller, priority, requestId: myReqId });
  setState(key, LOADING_STATE);

  const isStillCurrent = (): boolean =>
    myEpoch === sessionEpoch && activeRequests.get(key)?.requestId === myReqId;

  void (async () => {
    try {
      const [wordlist, knownLemmas] = await Promise.all([
        loadWordlist(),
        loadKnownLemmasCached(),
      ]);

      if (!isStillCurrent() || controller.signal.aborted) return;

      const parsed = extractDomText(paragraph.html);
      const targets = extractParagraphTargets(
        parsed,
        level,
        knownLemmas,
        wordlist,
        customFreqThreshold,
      );

      if (targets.length === 0) {
        activeRequests.delete(key);
        setState(key, DONE_EMPTY_STATE);
        return;
      }

      // 先批量查 IndexedDB glosses 缓存；全命中则不走网络
      const model = provider === 'google' ? GOOGLE_MODEL_KEY : DEFAULT_DEEPSEEK_MODEL;
      const targetLang = DEFAULT_TARGET_LANG;
      const cacheKeys: Array<[string, string, string, string]> = targets.map((t) => [
        t.lemma,
        provider === 'google' ? GOOGLE_WORD_ONLY_SENTENCE_HASH : hashSentence(t.sentence),
        model,
        targetLang,
      ]);

      const cachedRecords = await db.glosses.bulkGet(cacheKeys);
      if (!isStillCurrent() || controller.signal.aborted) return;

      const finalGlosses: Array<GlossResult | null> = new Array(targets.length).fill(null);
      const missingIndices: number[] = [];

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (
          provider === 'google' &&
          isMidSentenceProperNoun(t.surface, t.sentence, t.wordStartInSentence)
        ) {
          finalGlosses[i] = { lemma: t.lemma, pos: '', meaning: '', skip: true };
          continue;
        }
        const rec = cachedRecords[i];
        if (rec) {
          finalGlosses[i] = {
            lemma: rec.lemma,
            pos: rec.pos,
            meaning: rec.meaning,
            skip: rec.skip,
          };
        } else {
          missingIndices.push(i);
        }
      }

      // Google 模式下限制单次处理的新词上限，超出部分留待下次滚动再查
      const toFetchIndices =
        provider === 'google'
          ? missingIndices.slice(0, MAX_GOOGLE_NEW_WORDS_PER_PASS)
          : missingIndices;

      if (toFetchIndices.length > 0) {
        if (getTranslatorStatus(provider).state === 'blocked') {
          activeRequests.delete(key);
          setState(key, IDLE_STATE);
          return;
        }

        const latestPriority = activeRequests.get(key)?.priority ?? priority;
        const missingInputs = toFetchIndices.map((idx) => ({
          surface: targets[idx].surface,
          lemma: targets[idx].lemma,
          sentence: targets[idx].sentence,
          wordStartInSentence: targets[idx].wordStartInSentence,
          signal: controller.signal,
        }));

        const fetched = await requestGlosses(missingInputs, {
          provider,
          targetLang,
          model,
          priority: latestPriority,
          signal: controller.signal,
        });

        if (!isStillCurrent() || controller.signal.aborted) return;

        for (let i = 0; i < toFetchIndices.length; i++) {
          finalGlosses[toFetchIndices[i]] = fetched[i];
        }
      }

      if (!isStillCurrent() || controller.signal.aborted) return;

      activeRequests.delete(key);
      const result = buildAnnotatedHtml(parsed, targets, finalGlosses);
      setState(
        key,
        result ? { status: 'done', html: result.html, words: result.words } : DONE_EMPTY_STATE,
      );
    } catch (err: unknown) {
      if (!isStillCurrent()) return;
      activeRequests.delete(key);

      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort || getTranslatorStatus(provider).state === 'blocked') {
        setState(key, IDLE_STATE);
        return;
      }

      // 网络错误、限流、解析失败：进入 30s 冷却，保持原文、不显示错误提示
      cooldownUntil.set(key, Date.now() + FAILURE_COOLDOWN_MS);
      setState(key, IDLE_STATE);
    }
  })();
}

export function abortParagraphAnnotation(
  hash: string,
  level: VocabLevel,
  customFreqThreshold: number,
): void {
  const key = makeAnnotationKey(hash, level, customFreqThreshold);
  const req = activeRequests.get(key);
  if (!req) return;
  activeRequests.delete(key);
  req.controller.abort();
  if (states.get(key)?.status === 'loading') {
    setState(key, IDLE_STATE);
  }
}

/** 关闭生词注释或切到仅译文时，取消未完成请求，但保留已完成结果在内存中 */
export function cancelActiveAnnotations(): void {
  sessionEpoch++;
  for (const [key, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(key);
    if (states.get(key)?.status === 'loading') {
      setState(key, IDLE_STATE);
    }
  }
  cancelAllGlosses();
}

/** 英语水平、自定义阈值或翻译引擎变化时，清除旧配置对应的标注结果 */
export function clearAnnotationsForOtherConfigs(
  level: VocabLevel,
  customFreqThreshold: number,
  engineKey: string = getActiveAnnotationEngineKey(),
): void {
  const keepSuffix = `\0${makeConfigSuffix(level, customFreqThreshold, engineKey)}`;
  for (const [key, req] of Array.from(activeRequests.entries())) {
    if (!key.endsWith(keepSuffix)) {
      req.controller.abort();
      activeRequests.delete(key);
    }
  }
  for (const key of Array.from(cooldownUntil.keys())) {
    if (!key.endsWith(keepSuffix)) {
      cooldownUntil.delete(key);
    }
  }
  for (const key of Array.from(states.keys())) {
    if (!key.endsWith(keepSuffix)) {
      setState(key, IDLE_STATE);
    }
  }
}

/** 离开书籍时取消所有请求并释放内存状态 */
export function resetAnnotationSession(): void {
  cancelActiveAnnotations();
  states.clear();
  cooldownUntil.clear();
}

/**
 * 无闪烁原地刷新已挂载段落的生词标注（供「已掌握」与「撤销」调用）：
 * 1. 刷新 getKnownLemmas 内存缓存，清除未挂载段落的旧缓存（下次滚入视口再重算）；
 * 2. 对当前已挂载段落保留旧 HTML 显示不清空，直接基于本地 glosses 缓存算出新 HTML 后一次性替换；
 * 3. 在提交替换前调用 onBeforeReplace（captureAnchor），保证仅产生一次锚点补偿且 0 网络请求。
 */
export async function refreshMountedAnnotations(
  mountedParagraphs: Paragraph[],
  level: VocabLevel,
  customFreqThreshold: number,
  onBeforeReplace?: () => void,
): Promise<void> {
  sessionEpoch++;
  const myEpoch = sessionEpoch;

  cachedKnownLemmas = null;
  knownLemmasPromise = null;
  cooldownUntil.clear();

  for (const [key, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(key);
  }
  cancelAllGlosses();

  // 按 hash 去重已挂载段落，并清理所有未挂载段落的旧缓存
  const uniqueMounted = new Map<string, Paragraph>();
  const mountedKeys = new Set<string>();
  for (const p of mountedParagraphs) {
    const key = makeAnnotationKey(p.hash, level, customFreqThreshold);
    mountedKeys.add(key);
    if (!uniqueMounted.has(key)) {
      uniqueMounted.set(key, p);
    }
  }
  for (const key of Array.from(states.keys())) {
    if (!mountedKeys.has(key)) {
      states.delete(key);
    }
  }

  const [wordlist, knownLemmas] = await Promise.all([loadWordlist(), loadKnownLemmasCached()]);
  if (myEpoch !== sessionEpoch) return;

  const provider = activeAnnotationProvider;
  if (provider === 'none') return;
  const model = provider === 'google' ? GOOGLE_MODEL_KEY : DEFAULT_DEEPSEEK_MODEL;
  const targetLang = DEFAULT_TARGET_LANG;
  const pendingUpdates: Array<{ key: string; next: ParagraphAnnotationState }> = [];

  for (const [key, p] of uniqueMounted.entries()) {
    const prev = states.get(key);
    // 仅重算此前已经完成标注的已挂载段落，其余未处理的段落留待视口观察器正常触发
    if (!prev || prev.status !== 'done') continue;
    if (shouldSkipVocabParagraph(p.html)) continue;

    const parsed = extractDomText(p.html);
    const targets = extractParagraphTargets(
      parsed,
      level,
      knownLemmas,
      wordlist,
      customFreqThreshold,
    );

    if (targets.length === 0) {
      if (prev.html !== null) {
        pendingUpdates.push({ key, next: DONE_EMPTY_STATE });
      }
      continue;
    }

    const cacheKeys: Array<[string, string, string, string]> = targets.map((t) => [
      t.lemma,
      provider === 'google' ? GOOGLE_WORD_ONLY_SENTENCE_HASH : hashSentence(t.sentence),
      model,
      targetLang,
    ]);
    const cachedRecords = await db.glosses.bulkGet(cacheKeys);
    if (myEpoch !== sessionEpoch) return;

    const glosses: Array<GlossResult | null> = cachedRecords.map((rec) =>
      rec
        ? { lemma: rec.lemma, pos: rec.pos, meaning: rec.meaning, skip: rec.skip }
        : null,
    );

    const built = buildAnnotatedHtml(parsed, targets, glosses);
    const nextHtml = built?.html ?? null;
    if (nextHtml !== prev.html) {
      pendingUpdates.push({
        key,
        next: built
          ? { status: 'done', html: built.html, words: built.words }
          : DONE_EMPTY_STATE,
      });
    }
  }

  if (myEpoch !== sessionEpoch || pendingUpdates.length === 0) return;

  // 在一次性替换 DOM 前捕获最新锚点，替换后 ParagraphView 的 useLayoutEffect 统一恢复一次
  onBeforeReplace?.();
  for (const { key, next } of pendingUpdates) {
    setState(key, next);
  }
}

/**
 * 外部通用失效入口：刷新 getKnownLemmas 内存缓存并通知阅读器就地刷新已挂载段落。
 */
export function invalidateAnnotations(): void {
  cachedKnownLemmas = null;
  knownLemmasPromise = null;
  cooldownUntil.clear();
  for (const fn of invalidationListeners) {
    fn();
  }
}
