import type { CSSProperties } from 'react';

export interface BookOpenRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const PAPER_COVER_PALETTES: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: '#2F4A3A', fg: '#F1EBDD' },
  { bg: '#A5543A', fg: '#FBF1E4' },
  { bg: '#2B3A55', fg: '#EEE8DB' },
  { bg: '#B58A2B', fg: '#2A2218' },
  { bg: '#5B3A4A', fg: '#F3E7E3' },
  { bg: '#4A5560', fg: '#F2EEE6' },
  { bg: '#D8C9A8', fg: '#3A2F1F' },
  { bg: '#2E5E5E', fg: '#F0EADB' },
];

export function getCoverPlaceholderStyle(title: string): CSSProperties {
  let hash = 0;
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  }
  const p = PAPER_COVER_PALETTES[hash % PAPER_COVER_PALETTES.length];
  return {
    '--cover-bg': p.bg,
    '--cover-fg': p.fg,
  } as CSSProperties;
}
