import { useEffect, useRef, useState } from 'react';
import { getSetting, setSetting } from '../core/db';
import GuideModal from '../library/GuideModal';
import {
  buildChatCompletionsUrl,
  chatCompletion,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_MODEL,
  SETTING_DEEPSEEK_API_KEY,
  SETTING_DEEPSEEK_BASE_URL,
} from '../translate/deepseek';
import { resetTranslator, tripBreaker } from '../translate/translator';
import { cancelActiveTranslations } from '../translate/useTranslation';
import {
  createInitialDraft,
  saveAiConfigConsistently,
  updateAiDraft,
  type AiConfigSnapshot,
  type AiDraftState,
} from './aiConfigDraft';
import Dropdown, { type DropdownOption } from './Dropdown';
import {
  resolveAiModel,
  resolveTranslationProvider,
  THEMES,
  useReaderSettings,
} from './useReaderSettings';
import type {
  ActiveTranslationProvider,
  FontKey,
  ThemeKey,
  TranslationMode,
  VocabLevel,
} from './useReaderSettings';

const FONT_OPTIONS: ReadonlyArray<DropdownOption<FontKey>> = [
  { key: 'serif', label: '衬线' },
  { key: 'sans', label: '无衬线' },
  { key: 'system', label: '系统默认' },
];

const TRANSLATION_MODES: Array<{ key: TranslationMode; label: string }> = [
  { key: 'off', label: '仅原文' },
  { key: 'bilingual', label: '双语对照' },
  { key: 'translation', label: '仅译文' },
];

const ENGINE_OPTIONS: Array<{ key: ActiveTranslationProvider; label: string }> = [
  { key: 'google', label: 'Google 翻译' },
  { key: 'ai', label: '自定义 AI' },
];

type AiPresetKey = 'zhipu' | 'siliconflow' | 'deepseek';

interface AiPreset {
  key: AiPresetKey;
  label: string;
  baseUrl: string;
  model: string;
  portalUrl: string;
}

const AI_PRESETS: AiPreset[] = [
  {
    key: 'zhipu',
    label: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash-250414',
    portalUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
  {
    key: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen3-8B',
    portalUrl: 'https://cloud.siliconflow.cn',
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    baseUrl: DEFAULT_DEEPSEEK_BASE_URL,
    model: DEFAULT_DEEPSEEK_MODEL,
    portalUrl: 'https://platform.deepseek.com',
  },
];

const VOCAB_LEVEL_OPTIONS: ReadonlyArray<DropdownOption<VocabLevel>> = [
  { key: 'zk', label: '初中' },
  { key: 'gk', label: '高中' },
  { key: 'cet4', label: '四级' },
  { key: 'cet6', label: '六级' },
  { key: 'ky', label: '考研' },
  { key: 'ielts_toefl', label: '雅思 / 托福' },
  { key: 'custom', label: '自定义词频' },
];

function detectPreset(baseUrl: string, model: string): AiPresetKey {
  const b = baseUrl.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (b.includes('open.bigmodel.cn') || m.includes('glm-')) return 'zhipu';
  if (b.includes('siliconflow.cn') || m.includes('qwen')) return 'siliconflow';
  return 'deepseek';
}

interface RangeRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}

function RangeRow({ label, value, min, max, step, onChange }: RangeRowProps) {
  return (
    <div className="row">
      <label>{label}</label>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="val">{value}</span>
    </div>
  );
}

interface SettingsPanelProps {
  onApiConfigSaved?: () => void;
}

export default function SettingsPanel({ onApiConfigSaved }: SettingsPanelProps) {
  const s = useReaderSettings();

  const initialSnapshot: AiConfigSnapshot = {
    provider: resolveTranslationProvider({
      provider: s.provider,
      hasModel: Boolean(s.model?.trim()),
    }),
    apiKey: '',
    baseUrl: '',
    model: s.model ?? '',
  };

  const [savedSnapshot, setSavedSnapshot] = useState<AiConfigSnapshot>(initialSnapshot);
  const [draft, setDraft] = useState<AiDraftState>(() => createInitialDraft(initialSnapshot));
  const [configLoaded, setConfigLoaded] = useState(false);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saveStatus, setSaveStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const draftEpochRef = useRef(0);
  const testControllerRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [savedKey, savedBaseUrl] = await Promise.all([
        getSetting<string>(SETTING_DEEPSEEK_API_KEY),
        getSetting<string>(SETTING_DEEPSEEK_BASE_URL),
      ]);
      if (cancelled) return;
      const keyStr = typeof savedKey === 'string' ? savedKey : '';
      const baseStr = typeof savedBaseUrl === 'string' ? savedBaseUrl : '';
      const curState = useReaderSettings.getState();
      const resolvedProvider = resolveTranslationProvider({
        provider: curState.provider,
        hasApiKey: keyStr.trim().length > 0,
        hasBaseUrl: baseStr.trim().length > 0,
        hasModel: Boolean(curState.model?.trim()),
      });
      const snap: AiConfigSnapshot = {
        provider: resolvedProvider,
        apiKey: keyStr,
        baseUrl: baseStr,
        model: curState.model ?? '',
      };
      setSavedSnapshot(snap);
      setDraft(createInitialDraft(snap));
      draftEpochRef.current = 0;
      setConfigLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      testControllerRef.current?.abort();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  function patchDraft(patch: Partial<AiConfigSnapshot>) {
    testControllerRef.current?.abort();
    testControllerRef.current = null;
    setTesting(false);
    setTestResult(null);
    setSaveStatus(null);
    setDraft((prev) => {
      const next = updateAiDraft(prev, patch);
      draftEpochRef.current = next.draftEpoch;
      return next;
    });
  }

  function handleEngineToggle(target: ActiveTranslationProvider) {
    const next = draft.provider === target ? 'none' : target;
    if (next === 'google' || next === 'ai') {
      resetTranslator(next, { cooldownMs: 2000 });
    }
    patchDraft({ provider: next });
  }

  function applyPreset(preset: AiPreset) {
    patchDraft({
      provider: 'ai',
      baseUrl: preset.baseUrl,
      model: preset.model,
    });
  }

  function showToast(message: string) {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast(message);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2800);
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      showToast('已复制网址，请在浏览器中打开');
    } catch {
      showToast(`请手动复制：${url}`);
    }
  }

  async function onTestConnection() {
    if (testing || saving) return;

    const testEpoch = draftEpochRef.current;
    const trimmedKey = draft.apiKey.trim();
    const trimmedBaseUrl = draft.baseUrl.trim();
    const trimmedModel = resolveAiModel(draft.model);

    testControllerRef.current?.abort();
    const controller = new AbortController();
    testControllerRef.current = controller;

    setTesting(true);
    setTestResult(null);
    const t0 = performance.now();

    try {
      const reply = await chatCompletion({
        apiKey: trimmedKey,
        baseUrl: trimmedBaseUrl || undefined,
        model: trimmedModel,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
        signal: controller.signal,
        timeoutMs: 20_000,
      });
      if (draftEpochRef.current !== testEpoch || controller.signal.aborted) return;
      const ms = Math.round(performance.now() - t0);
      setTestResult({
        ok: true,
        message: `连接成功（${ms} ms）：${reply.trim().slice(0, 60)}`,
      });
    } catch (err) {
      if (draftEpochRef.current !== testEpoch || controller.signal.aborted) return;
      const message =
        err instanceof Error && err.message
          ? err.message
          : '连接测试失败，请检查网络与接口配置';
      setTestResult({
        ok: false,
        message,
      });
    } finally {
      if (testControllerRef.current === controller) {
        testControllerRef.current = null;
        setTesting(false);
      }
    }
  }

  async function onSaveAndApply() {
    if (saving || !configLoaded) return;

    if (draft.provider === 'ai') {
      try {
        buildChatCompletionsUrl(draft.baseUrl || undefined);
      } catch (err) {
        setSaveStatus({
          ok: false,
          message: err instanceof Error ? err.message : 'Base URL 格式无效',
        });
        return;
      }
    }

    testControllerRef.current?.abort();
    testControllerRef.current = null;
    setTesting(false);
    setSaving(true);
    setSaveStatus(null);

    const nextSnapshot: AiConfigSnapshot = {
      provider: draft.provider,
      apiKey: draft.apiKey.trim(),
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
    };

    try {
      const res = await saveAiConfigConsistently(savedSnapshot, nextSnapshot, {
        pauseAndCancel: () => {
          cancelActiveTranslations();
        },
        persistIndexedDb: async (key, base) => {
          await Promise.all([
            setSetting(SETTING_DEEPSEEK_API_KEY, key),
            setSetting(SETTING_DEEPSEEK_BASE_URL, base),
          ]);
        },
        persistLocalSettings: (provider, model) => {
          s.update({ provider, model });
        },
        publishAndResume: () => {
          if (nextSnapshot.provider !== 'none') {
            resetTranslator(nextSnapshot.provider);
          }
          onApiConfigSaved?.();
        },
        keepPausedOnRollbackFailure: (reason) => {
          tripBreaker(0, reason, 'ai');
        },
      });

      if (res.ok) {
        setSavedSnapshot(nextSnapshot);
        setDraft((prev) => ({
          ...nextSnapshot,
          draftEpoch: prev.draftEpoch,
          keyClearedByOriginSwitch: false,
        }));
        setSaveStatus({ ok: true, message: '已保存并应用' });
      } else {
        setSaveStatus({
          ok: false,
          message: res.error ?? '保存失败，请重试',
        });
      }
    } finally {
      setSaving(false);
    }
  }

  const activePresetKey = detectPreset(draft.baseUrl, draft.model);
  const activePreset = AI_PRESETS.find((p) => p.key === activePresetKey) ?? AI_PRESETS[0];
  const isWebEnv = typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window);

  const isDirty =
    configLoaded &&
    (draft.provider !== savedSnapshot.provider ||
      draft.apiKey.trim() !== savedSnapshot.apiKey.trim() ||
      draft.baseUrl.trim() !== savedSnapshot.baseUrl.trim() ||
      draft.model.trim() !== savedSnapshot.model.trim());

  return (
    <>
      <div className="panel settings">
        <div className="row">
          <label>背景</label>
          <div className="swatches">
            {(Object.keys(THEMES) as ThemeKey[]).map((k) => (
              <button
                key={k}
                type="button"
                className={`swatch${s.theme === k ? ' active' : ''}`}
                style={{ background: THEMES[k].bg, color: THEMES[k].fg }}
                title={THEMES[k].label}
                onClick={() => s.update({ theme: k })}
              >
                A
              </button>
            ))}
          </div>
        </div>

        <div className="row">
          <label htmlFor="reader-font-select">字体</label>
          <Dropdown
            id="reader-font-select"
            value={s.font}
            options={FONT_OPTIONS}
            ariaLabel="字体"
            onChange={(v) => s.update({ font: v })}
          />
        </div>

        <RangeRow label="字号" value={s.fontSize} min={14} max={32} step={1} onChange={(v) => s.update({ fontSize: v })} />
        <RangeRow label="行距" value={s.lineHeight} min={1.2} max={2.6} step={0.1} onChange={(v) => s.update({ lineHeight: v })} />
        <RangeRow label="段距" value={s.paragraphGap} min={0} max={2} step={0.1} onChange={(v) => s.update({ paragraphGap: v })} />
        <RangeRow label="页宽" value={s.pageWidth} min={480} max={1000} step={20} onChange={(v) => s.update({ pageWidth: v })} />

        <div className="settings-section">
          <div className="settings-section-title">翻译</div>

          <div className="row">
            <label className="wide">翻译引擎</label>
            <div className="mode-group">
              {ENGINE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`mode-btn${draft.provider === opt.key ? ' active' : ''}`}
                  aria-pressed={draft.provider === opt.key}
                  onClick={() => handleEngineToggle(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {draft.provider === 'google' && (
            <p className="ai-action-note">
              非官方接口，原文会发送到 Google，可能随时失效
            </p>
          )}

          <div className="row">
            <label className="wide">显示模式</label>
            <div className="mode-group">
              {TRANSLATION_MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className={`mode-btn${s.translationMode === m.key ? ' active' : ''}`}
                  onClick={() => s.update({ translationMode: m.key })}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {draft.provider === 'ai' && (
            <>
              <div className="ai-presets" role="group" aria-label="AI 预设">
                {AI_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className={`ai-preset-pill${activePresetKey === preset.key ? ' active' : ''}`}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              {isWebEnv && activePresetKey === 'zhipu' && (
                <p className="ai-action-note">仅桌面版可用</p>
              )}

              {draft.keyClearedByOriginSwitch && (
                <p className="ai-action-note">
                  已切换服务商，请重新填写 API Key 并保存
                </p>
              )}

              <div className="row">
                <label className="wide" htmlFor="deepseek-api-key">
                  API Key
                </label>
                <input
                  id="deepseek-api-key"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="输入 API Key"
                  value={draft.apiKey}
                  onChange={(e) => patchDraft({ apiKey: e.target.value })}
                />
              </div>

              <details className="ai-guide-details">
                <summary>获取 API Key</summary>
                <div className="ai-guide-url-row" style={{ marginTop: 6 }}>
                  <code className="ai-guide-url">{activePreset.portalUrl}</code>
                  <button
                    type="button"
                    className="copy-url-btn"
                    onClick={() => void copyUrl(activePreset.portalUrl)}
                  >
                    复制网址
                  </button>
                </div>
              </details>

              <div className="row">
                <label className="wide" htmlFor="deepseek-base-url">
                  Base URL
                </label>
                <input
                  id="deepseek-base-url"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={DEFAULT_DEEPSEEK_BASE_URL}
                  value={draft.baseUrl}
                  onChange={(e) => patchDraft({ baseUrl: e.target.value })}
                />
              </div>

              <div className="row">
                <label className="wide" htmlFor="ai-model-input">
                  模型
                </label>
                <input
                  id="ai-model-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={DEFAULT_DEEPSEEK_MODEL}
                  value={draft.model}
                  onChange={(e) => patchDraft({ model: e.target.value })}
                />
              </div>
            </>
          )}

          <div className="ai-action-row">
            {draft.provider === 'ai' && (
              <button
                type="button"
                className="test-btn"
                disabled={testing || saving}
                onClick={() => void onTestConnection()}
              >
                {testing ? '测试中…' : '测试连接'}
              </button>
            )}
            <button
              type="button"
              className="save-apply-btn"
              disabled={saving || !configLoaded || !isDirty}
              onClick={() => void onSaveAndApply()}
            >
              {saving ? '保存中…' : '保存并应用'}
            </button>
          </div>

          {testResult && (
            <div className={`test-status ${testResult.ok ? 'ok' : 'err'}`}>
              <div>{testResult.message}</div>
            </div>
          )}

          {saveStatus && (
            <div className={`test-status ${saveStatus.ok ? 'ok' : 'err'}`}>
              <div>{saveStatus.message}</div>
            </div>
          )}
        </div>

        <div className="settings-section">
          <div className="settings-section-title">生词</div>

          <div className="row">
            <label className="wide">生词注释</label>
            <div className="mode-group">
              <button
                type="button"
                className={`mode-btn${!s.annotateEnabled ? ' active' : ''}`}
                onClick={() => s.update({ annotateEnabled: false })}
              >
                关闭
              </button>
              <button
                type="button"
                className={`mode-btn${s.annotateEnabled ? ' active' : ''}`}
                onClick={() => s.update({ annotateEnabled: true })}
              >
                开启
              </button>
            </div>
          </div>

          <div className="row">
            <label className="wide" htmlFor="vocab-level-select">
              英语水平
            </label>
            <Dropdown
              id="vocab-level-select"
              value={s.vocabLevel}
              options={VOCAB_LEVEL_OPTIONS}
              ariaLabel="英语水平"
              onChange={(v) => s.update({ vocabLevel: v })}
            />
          </div>

          {s.vocabLevel === 'custom' && (
            <RangeRow
              label="词频"
              value={s.vocabFreqThreshold}
              min={1000}
              max={20000}
              step={500}
              onChange={(v) => s.update({ vocabFreqThreshold: v })}
            />
          )}
        </div>

        <div className="settings-section">
          <button
            type="button"
            className="settings-guide-btn"
            onClick={() => setGuideOpen(true)}
          >
            使用指南
          </button>
        </div>
      </div>

      <GuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />

      {toast && (
        <div className="app-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </>
  );
}
