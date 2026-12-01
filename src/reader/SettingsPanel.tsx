import { THEMES, useReaderSettings } from './useReaderSettings';
import type { FontKey, ThemeKey } from './useReaderSettings';

const FONT_LABELS: Record<FontKey, string> = {
  serif: '衬线',
  sans: '无衬线',
  system: '系统默认',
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

export default function SettingsPanel() {
  const s = useReaderSettings();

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
    </div>
  );
}
