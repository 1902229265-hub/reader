import { useEffect, useState } from 'react';
import { getSetting, setSetting } from '../core/db';
import {
  chatCompletion,
  DEFAULT_DEEPSEEK_BASE_URL,
  SETTING_DEEPSEEK_API_KEY,
  SETTING_DEEPSEEK_BASE_URL,
} from '../translate/deepseek';
import { resetTranslator } from '../translate/translator';
import { THEMES, useReaderSettings } from './useReaderSettings';
import type { FontKey, ThemeKey, TranslationMode, VocabLevel } from './useReaderSettings';

const FONT_LABELS: Record<FontKey, string> = {
  serif: '衬线',
  sans: '无衬线',
  system: '系统默认',
};

const TRANSLATION_MODES: Array<{ key: TranslationMode; label: string }> = [
  { key: 'off', label: '仅原文' },
  { key: 'bilingual', label: '双语对照' },
  { key: 'translation', label: '仅译文' },
];

const VOCAB_LEVEL_LABELS: Record<VocabLevel, string> = {
  zk: '初中',
  gk: '高中',
  cet4: '四级',
  cet6: '六级',
  ky: '考研',
  ielts_toefl: '雅思 / 托福',
  custom: '自定义词频阈值',
};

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

  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [savedKey, savedBaseUrl] = await Promise.all([
        getSetting<string>(SETTING_DEEPSEEK_API_KEY),
        getSetting<string>(SETTING_DEEPSEEK_BASE_URL),
      ]);
      if (cancelled) return;
      if (typeof savedKey === 'string') setApiKey(savedKey);
      if (typeof savedBaseUrl === 'string') setBaseUrl(savedBaseUrl);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function saveApiKey() {
    void setSetting(SETTING_DEEPSEEK_API_KEY, apiKey.trim()).then(() => {
      resetTranslator();
      onApiConfigSaved?.();
    });
  }

  function saveBaseUrl() {
    void setSetting(SETTING_DEEPSEEK_BASE_URL, baseUrl.trim()).then(() => {
      resetTranslator();
      onApiConfigSaved?.();
    });
  }

  async function onTestConnection() {
    const trimmedKey = apiKey.trim();
    const trimmedBaseUrl = baseUrl.trim();
    await Promise.all([
      setSetting(SETTING_DEEPSEEK_API_KEY, trimmedKey),
      setSetting(SETTING_DEEPSEEK_BASE_URL, trimmedBaseUrl),
    ]);
    resetTranslator();
    onApiConfigSaved?.();

    setTesting(true);
    setTestResult(null);
    const t0 = performance.now();
    try {
      const reply = await chatCompletion({
        apiKey: trimmedKey,
        baseUrl: trimmedBaseUrl || undefined,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
      });
      const ms = Math.round(performance.now() - t0);
      setTestResult({
        ok: true,
        message: `连接成功（${ms} ms）：${reply.trim()}`,
      });
    } catch (err) {
      const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const safeMessage = trimmedKey ? raw.split(trimmedKey).join('[REDACTED]') : raw;
      setTestResult({
        ok: false,
        message: safeMessage,
      });
    } finally {
      setTesting(false);
    }
  }

  return (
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
        <label>字体</label>
        <select value={s.font} onChange={(e) => s.update({ font: e.target.value as FontKey })}>
          {(Object.keys(FONT_LABELS) as FontKey[]).map((k) => (
            <option key={k} value={k}>
              {FONT_LABELS[k]}
            </option>
          ))}
        </select>
      </div>

      <RangeRow label="字号" value={s.fontSize} min={14} max={32} step={1} onChange={(v) => s.update({ fontSize: v })} />
      <RangeRow label="行距" value={s.lineHeight} min={1.2} max={2.6} step={0.1} onChange={(v) => s.update({ lineHeight: v })} />
      <RangeRow label="段距" value={s.paragraphGap} min={0} max={2} step={0.1} onChange={(v) => s.update({ paragraphGap: v })} />
      <RangeRow label="页宽" value={s.pageWidth} min={480} max={1000} step={20} onChange={(v) => s.update({ pageWidth: v })} />

      <div className="settings-section">
        <div className="settings-section-title">翻译</div>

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

        <div className="row">
          <label className="wide" htmlFor="deepseek-api-key">
            API Key
          </label>
          <input
            id="deepseek-api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="sk-..."
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            onBlur={saveApiKey}
          />
        </div>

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
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={saveBaseUrl}
          />
        </div>

        <div className="row">
          <button
            type="button"
            className="test-btn"
            disabled={testing}
            onClick={() => void onTestConnection()}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
        </div>

        {testResult && (
          <div className={`test-status ${testResult.ok ? 'ok' : 'err'}`}>
            <div>{testResult.message}</div>
            {!testResult.ok && (
              <div className="test-hint">如果是跨域或网络问题，请打开 F12 控制台查看详细信息。</div>
            )}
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
          <select
            id="vocab-level-select"
            value={s.vocabLevel}
            onChange={(e) => s.update({ vocabLevel: e.target.value as VocabLevel })}
          >
            {(Object.keys(VOCAB_LEVEL_LABELS) as VocabLevel[]).map((k) => (
              <option key={k} value={k}>
                {VOCAB_LEVEL_LABELS[k]}
              </option>
            ))}
          </select>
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
    </div>
  );
}
