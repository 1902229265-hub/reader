import { useCallback, useSyncExternalStore } from 'react';
import type { Paragraph } from '../core/types';
import type { TranslationProvider } from '../reader/useReaderSettings';
import {
  cancelAllTranslations,
  DEFAULT_TARGET_LANG,
  getCachedTranslations,
  getModelForProvider,
  getTranslatorStatus,
  requestTranslation,
  shouldSkipTranslation,
  subscribeTranslatorStatus,
  type TranslatePriority,
} from './translator';

export type ParagraphTranslationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; text: string; fresh?: boolean }
  | { status: 'skipped' }
  | { status: 'error'; message: string };

const IDLE_STATE: ParagraphTranslationState = { status: 'idle' };
const LOADING_STATE: ParagraphTranslationState = { status: 'loading' };
const SKIPPED_STATE: ParagraphTranslationState = { status: 'skipped' };

interface ActiveRequest {
  controller: AbortController;
  priority: TranslatePriority;
}

const states = new Map<string, ParagraphTranslationState>();
const listeners = new Map<string, Set<() => void>>();
const activeRequests = new Map<string, ActiveRequest>();

let sessionEpoch = 0;
let activeProvider: TranslationProvider = 'none';
let activeModel = 'deepseek-chat';

export function setActiveTranslationConfig(
  provider: TranslationProvider,
  model?: string,
): boolean {
  const normalizedModel = model?.trim() || 'deepseek-chat';
  if (activeProvider === provider && activeModel === normalizedModel) return false;
  activeProvider = provider;
  activeModel = normalizedModel;
  resetInMemoryTranslations();
  return true;
}

export function resetInMemoryTranslations(): void {
  sessionEpoch++;
  for (const [hash, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(hash);
  }
  cancelAllTranslations();
  const prevKeys = Array.from(states.keys());
  states.clear();
  for (const hash of prevKeys) {
    notify(hash);
  }
}

function notify(hash: string): void {
  const set = listeners.get(hash);
  if (!set) return;
  for (const fn of set) {
    fn();
  }
}

function setState(hash: string, next: ParagraphTranslationState): void {
  const prev = states.get(hash);
  if (prev === next) return;
  if (next === IDLE_STATE) {
    states.delete(hash);
  } else {
    states.set(hash, next);
  }
  notify(hash);
}

// 仅当当前激活引擎熔断时，清理进行中/失败中的段落状态
subscribeTranslatorStatus((status, provider) => {
  if (status.state !== 'blocked' || provider !== activeProvider) return;
  for (const [hash, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(hash);
  }
  for (const [hash, st] of Array.from(states.entries())) {
    if (st.status === 'loading' || st.status === 'error') {
      setState(hash, IDLE_STATE);
    }
  }
});

export function useParagraphTranslation(hash: string): ParagraphTranslationState {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let set = listeners.get(hash);
      if (!set) {
        set = new Set();
        listeners.set(hash, set);
      }
      set.add(onStoreChange);
      return () => {
        const current = listeners.get(hash);
        if (!current) return;
        current.delete(onStoreChange);
        if (current.size === 0) {
          listeners.delete(hash);
        }
      };
    },
    [hash],
  );

  const getSnapshot = useCallback((): ParagraphTranslationState => {
    return states.get(hash) ?? IDLE_STATE;
  }, [hash]);

  return useSyncExternalStore(subscribe, getSnapshot);
}

/**
 * 在章节提交渲染前批量读取 IndexedDB 缓存并写入 store，
 * 使段落挂载时即拥有最终译文与高度。
 */
export async function hydrateChapterTranslations(paragraphs: Paragraph[]): Promise<void> {
  if (activeProvider === 'none') return;
  const myEpoch = sessionEpoch;
  const hashesToQuery: string[] = [];
  for (const p of paragraphs) {
    if (shouldSkipTranslation(p)) {
      setState(p.hash, SKIPPED_STATE);
      continue;
    }
    const existing = states.get(p.hash);
    if (existing?.status === 'done' || existing?.status === 'skipped') continue;
    hashesToQuery.push(p.hash);
  }

  if (hashesToQuery.length === 0) return;
  const modelKey = getModelForProvider(activeProvider, activeModel);
  const cached = await getCachedTranslations(hashesToQuery, DEFAULT_TARGET_LANG, modelKey);
  // 异步读取 IndexedDB 返回后比对配置代次，防止旧配置缓存回填串用
  if (myEpoch !== sessionEpoch) return;
  for (const [hash, text] of cached.entries()) {
    setState(hash, { status: 'done', text, fresh: false });
  }
}

export function requestParagraphTranslation(
  paragraph: Paragraph,
  priority: TranslatePriority,
): void {
  if (activeProvider === 'none') return;
  if (getTranslatorStatus(activeProvider).state === 'blocked') return;

  const hash = paragraph.hash;
  const current = states.get(hash);
  if (current?.status === 'done' || current?.status === 'skipped' || current?.status === 'error') {
    return;
  }

  if (shouldSkipTranslation(paragraph)) {
    setState(hash, SKIPPED_STATE);
    return;
  }

  const existingReq = activeRequests.get(hash);
  if (existingReq) {
    if (priority === 'high' && existingReq.priority === 'low') {
      existingReq.priority = 'high';
      // 触发 translator 内部的优先级提升；结果仍由原请求处理
      void requestTranslation(paragraph, {
        provider: activeProvider,
        model: activeModel,
        priority: 'high',
        signal: existingReq.controller.signal,
      }).catch(() => {});
    }
    return;
  }

  const controller = new AbortController();
  const myEpoch = sessionEpoch;
  activeRequests.set(hash, { controller, priority });
  setState(hash, LOADING_STATE);

  void requestTranslation(paragraph, {
    provider: activeProvider,
    model: activeModel,
    priority,
    signal: controller.signal,
  })
    .then((text) => {
      if (myEpoch !== sessionEpoch) return;
      if (activeRequests.get(hash)?.controller !== controller) return;
      activeRequests.delete(hash);
      setState(hash, text ? { status: 'done', text, fresh: true } : SKIPPED_STATE);
    })
    .catch((err: unknown) => {
      if (myEpoch !== sessionEpoch) return;
      if (activeRequests.get(hash)?.controller !== controller) return;
      activeRequests.delete(hash);

      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (
        isAbort ||
        (activeProvider !== 'none' && getTranslatorStatus(activeProvider).state === 'blocked')
      ) {
        setState(hash, IDLE_STATE);
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      setState(hash, { status: 'error', message });
    });
}

export function retryParagraphTranslation(paragraph: Paragraph): void {
  if (activeProvider === 'none') return;
  if (getTranslatorStatus(activeProvider).state === 'blocked') return;
  const hash = paragraph.hash;
  if (states.get(hash)?.status === 'error') {
    setState(hash, IDLE_STATE);
  }
  requestParagraphTranslation(paragraph, 'high');
}

export function abortParagraphTranslation(hash: string): void {
  const req = activeRequests.get(hash);
  if (!req) return;
  activeRequests.delete(hash);
  req.controller.abort();
  if (states.get(hash)?.status === 'loading') {
    setState(hash, IDLE_STATE);
  }
}

/** 切回「仅原文」时取消未完成请求，保留内存中的已译缓存 */
export function cancelActiveTranslations(): void {
  sessionEpoch++;
  for (const [hash, req] of Array.from(activeRequests.entries())) {
    req.controller.abort();
    activeRequests.delete(hash);
    if (states.get(hash)?.status === 'loading') {
      setState(hash, IDLE_STATE);
    }
  }
  cancelAllTranslations();
}

/** 离开书籍（组件卸载）时取消所有请求并释放内存状态 */
export function resetTranslationSession(): void {
  cancelActiveTranslations();
  states.clear();
}
