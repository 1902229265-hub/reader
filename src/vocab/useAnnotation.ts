import { useCallback, useSyncExternalStore } from 'react';
import { db } from '../core/db';
import type { Paragraph } from '../core/types';
import { DEFAULT_DEEPSEEK_MODEL } from '../translate/deepseek';
import {
  DEFAULT_TARGET_LANG,
  getTranslatorStatus,
  subscribeTranslatorStatus,
  type TranslatePriority,
} from '../translate/translator';
import { shouldSkipVocabParagraph, type VocabLevel } from './annotate';
import {
  cancelAllGlosses,
  hashSentence,
  requestGlosses,
  type GlossResult,
} from './glossary';
import {
  buildAnnotatedHtml,
  extractDomText,
  extractParagraphTargets,
} from './htmlAnnotate';
import { getKnownLemmas } from './vocabStore';
import { loadWordlist } from './wordlist';

export type ParagraphAnnotationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; html: string | null };

const IDLE_STATE: ParagraphAnnotationState = { status: 'idle' };
const LOADING_STATE: ParagraphAnnotationState = { status: 'loading' };
const DONE_EMPTY_STATE: ParagraphAnnotationState = { status: 'done', html: null };

const FAILURE_COOLDOWN_MS = 30_000;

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

let cachedKnownLemmas: Set<string> | null = null;
let knownLemmasPromise: Promise<Set<string>> | null = null;

function makeConfigSuffix(level: VocabLevel, customFreqThreshold: number): string {
  return `${level}\0${level === 'custom' ? customFreqThreshold : 0}`;
}

export function makeAnnotationKey(
  hash: string,
  level: VocabLevel,
  customFreqThreshold: number,
): string {
  return `${hash}\0${makeConfigSuffix(level, customFreqThreshold)}`;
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

// 引擎熔断时，中止所有在途注释请求并复位 loading 状态
subscribeTranslatorStatus((status) => {
  if (status.state !== 'blocked') return;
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
): ParagraphAnnotationState {
  const key = makeAnnotationKey(hash, level, customFreqThreshold);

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

export function requestParagraphAnnotation(
  paragraph: Paragraph,
  priority: TranslatePriority,
  level: VocabLevel,
  customFreqThreshold: number,
): void {
  if (getTranslatorStatus().state === 'blocked') return;

  const key = makeAnnotationKey(paragraph.hash, level, customFreqThreshold);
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
      const model = DEFAULT_DEEPSEEK_MODEL;
      const targetLang = DEFAULT_TARGET_LANG;
      const cacheKeys: Array<[string, string, string, string]> = targets.map((t) => [
        t.lemma,
        hashSentence(t.sentence),
        model,
        targetLang,
      ]);

      const cachedRecords = await db.glosses.bulkGet(cacheKeys);
      if (!isStillCurrent() || controller.signal.aborted) return;

      const finalGlosses: Array<GlossResult | null> = new Array(targets.length).fill(null);
      const missingIndices: number[] = [];

      for (let i = 0; i < targets.length; i++) {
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

      if (missingIndices.length > 0) {
        if (getTranslatorStatus().state === 'blocked') {
          activeRequests.delete(key);
          setState(key, IDLE_STATE);
          return;
        }

        const latestPriority = activeRequests.get(key)?.priority ?? priority;
        const missingInputs = missingIndices.map((idx) => ({
          surface: targets[idx].surface,
          lemma: targets[idx].lemma,
          sentence: targets[idx].sentence,
          signal: controller.signal,
        }));

        const fetched = await requestGlosses(missingInputs, {
          targetLang,
          model,
          priority: latestPriority,
          signal: controller.signal,
        });

        if (!isStillCurrent() || controller.signal.aborted) return;

        for (let i = 0; i < missingIndices.length; i++) {
          finalGlosses[missingIndices[i]] = fetched[i];
        }
      }

      if (!isStillCurrent() || controller.signal.aborted) return;

      activeRequests.delete(key);
      const annotatedHtml = buildAnnotatedHtml(parsed, targets, finalGlosses);
      setState(key, annotatedHtml ? { status: 'done', html: annotatedHtml } : DONE_EMPTY_STATE);
    } catch (err: unknown) {
      if (!isStillCurrent()) return;
      activeRequests.delete(key);

      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort || getTranslatorStatus().state === 'blocked') {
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

/** 英语水平或自定义阈值变化时，清除旧配置对应的标注结果 */
export function clearAnnotationsForOtherConfigs(
  level: VocabLevel,
  customFreqThreshold: number,
): void {
  const keepSuffix = `\0${makeConfigSuffix(level, customFreqThreshold)}`;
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
 * 清除所有标注结果并刷新 getKnownLemmas 内存缓存，通知已订阅段落重新处理
 * （供后续「标记已掌握」等功能调用）。
 */
export function invalidateAnnotations(): void {
  sessionEpoch++;
  cachedKnownLemmas = null;
  knownLemmasPromise = null;

  for (const [key, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(key);
  }
  cancelAllGlosses();
  cooldownUntil.clear();

  const keysToNotify = new Set<string>([...states.keys(), ...listeners.keys()]);
  states.clear();
  for (const key of keysToNotify) {
    notify(key);
  }
  for (const fn of invalidationListeners) {
    fn();
  }
}
