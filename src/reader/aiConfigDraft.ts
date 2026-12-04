import {
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_MODEL,
  extractBaseUrlOrigin,
} from '../translate/deepseek';
import type { TranslationProvider } from './useReaderSettings';

export interface AiConfigSnapshot {
  provider: TranslationProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface AiDraftState extends AiConfigSnapshot {
  draftEpoch: number;
  keyClearedByOriginSwitch: boolean;
}

export function createInitialDraft(snapshot: AiConfigSnapshot): AiDraftState {
  return {
    ...snapshot,
    draftEpoch: 0,
    keyClearedByOriginSwitch: false,
  };
}

/**
 * 更新草稿字段；当跨服务商 origin 修改 Base URL 或切换预设时，
 * 自动清空草稿中的旧 apiKey，避免将旧厂商密钥意外发往新厂商。
 */
export function updateAiDraft(
  prev: AiDraftState,
  patch: Partial<AiConfigSnapshot>,
): AiDraftState {
  const nextBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : prev.baseUrl;
  const prevOrigin = extractBaseUrlOrigin(prev.baseUrl || DEFAULT_DEEPSEEK_BASE_URL);
  const nextOrigin = extractBaseUrlOrigin(nextBaseUrl || DEFAULT_DEEPSEEK_BASE_URL);
  const originChanged =
    patch.baseUrl !== undefined &&
    prevOrigin !== null &&
    nextOrigin !== null &&
    prevOrigin !== nextOrigin;

  const clearedKey = originChanged && patch.apiKey === undefined && prev.apiKey.trim().length > 0;
  const nextApiKey = clearedKey ? '' : patch.apiKey !== undefined ? patch.apiKey : prev.apiKey;

  return {
    provider: patch.provider !== undefined ? patch.provider : prev.provider,
    apiKey: nextApiKey,
    baseUrl: nextBaseUrl,
    model: patch.model !== undefined ? patch.model : prev.model,
    draftEpoch: prev.draftEpoch + 1,
    keyClearedByOriginSwitch: clearedKey
      ? true
      : patch.apiKey !== undefined && patch.apiKey.trim().length > 0
        ? false
        : prev.keyClearedByOriginSwitch,
  };
}

export interface ConsistentSaveDeps {
  pauseAndCancel: () => void;
  persistIndexedDb: (apiKey: string, baseUrl: string) => Promise<void>;
  persistLocalSettings: (provider: TranslationProvider, model: string | undefined) => void;
  publishAndResume: () => void;
  keepPausedOnRollbackFailure: (reason: string) => void;
}

export interface ConsistentSaveResult {
  ok: boolean;
  error?: string;
  rolledBack?: boolean;
  rollbackFailed?: boolean;
}

/**
 * 一致性保存流程（非跨存储崩溃原子事务）：
 * 1. 先暂停/取消当前翻译任务；
 * 2. 持久化 IndexedDB（apiKey/baseUrl）与 localStorage（provider/model）；
 * 3. 全部成功后统一发布新配置并恢复；
 * 4. 任一步失败时尝试按旧快照恢复；若恢复也失败，则保持暂停并提示重新保存。
 */
export async function saveAiConfigConsistently(
  previous: AiConfigSnapshot,
  next: AiConfigSnapshot,
  deps: ConsistentSaveDeps,
): Promise<ConsistentSaveResult> {
  deps.pauseAndCancel();

  const cleanKey = next.apiKey.trim();
  const cleanBaseUrl = next.baseUrl.trim();
  const cleanModel = next.model.trim() || undefined;

  let idbWritten = false;
  try {
    await deps.persistIndexedDb(cleanKey, cleanBaseUrl);
    idbWritten = true;
    deps.persistLocalSettings(next.provider, cleanModel);
    deps.publishAndResume();
    return { ok: true };
  } catch {
    // 尝试按旧配置快照回滚
    try {
      if (idbWritten) {
        await deps.persistIndexedDb(previous.apiKey.trim(), previous.baseUrl.trim());
      }
      deps.persistLocalSettings(
        previous.provider,
        previous.model.trim() || DEFAULT_DEEPSEEK_MODEL,
      );
      deps.publishAndResume();
      return {
        ok: false,
        rolledBack: true,
        error: '保存配置失败，已恢复为之前的配置，请稍后重试',
      };
    } catch {
      const reason = '配置保存失败且自动恢复未完成，已暂停 AI 请求，请检查配置后重新保存';
      deps.keepPausedOnRollbackFailure(reason);
      return {
        ok: false,
        rolledBack: false,
        rollbackFailed: true,
        error: reason,
      };
    }
  }
}
