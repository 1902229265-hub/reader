import type { CSSProperties } from 'react';

export interface BookOpenRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const MORANDI_PALETTES: ReadonlyArray<{ bg: string; fg: string; accent: string }> = [
  { bg: '#dde4dc', fg: '#2e3b32', accent: '#b5c4b3' }, // 灰豆绿
  { bg: '#dce3ea', fg: '#2a3642', accent: '#b3c2d1' }, // 雾霾蓝
  { bg: '#ece5d8', fg: '#463b2f', accent: '#cfc2ab' }, // 暖米麻
  { bg: '#eadcd5', fg: '#4c342b', accent: '#cfb3a6' }, // 陶土粉
  { bg: '#e6dfe6', fg: '#3e3340', accent: '#c6b8c7' }, // 烟灰紫
  { bg: '#e3e5d7', fg: '#393d2b', accent: '#c1c5ae' }, // 橄榄青
  { bg: '#e5e1dc', fg: '#3d3833', accent: '#c5beb6' }, // 燕麦灰
  { bg: '#dfe5e6', fg: '#2d3b3e', accent: '#b6c4c7' }, // 青石蓝
];

export function getMorandiStyle(seed: string): CSSProperties {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const p = MORANDI_PALETTES[hash % MORANDI_PALETTES.length];
  return {
    '--cover-bg': p.bg,
    '--cover-fg': p.fg,
    '--cover-accent': p.accent,
  } as CSSProperties;
}
