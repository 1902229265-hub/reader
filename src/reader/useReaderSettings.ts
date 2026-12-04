import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { VocabLevel } from '../vocab/annotate';

export type FontKey = 'serif' | 'sans' | 'system';
export type ThemeKey = 'white' | 'sepia' | 'green' | 'dark' | 'black';
export type TranslationMode = 'off' | 'bilingual' | 'translation';
export type ActiveTranslationProvider = 'google' | 'ai';
export type TranslationProvider = 'none' | ActiveTranslationProvider;
export type { VocabLevel };

export const FONT_STACKS: Record<FontKey, string> = {
  serif: 'Georgia, "Noto Serif SC", "Source Han Serif SC", "Songti SC", SimSun, serif',
  sans: '"Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  system: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
};

export const THEMES: Record<ThemeKey, { label: string; bg: string; fg: string }> = {
  white: { label: '白色', bg: '#ffffff', fg: '#1f2328' },
  sepia: { label: '护眼米黄', bg: '#f4ecd8', fg: '#5b4636' },
  green: { label: '豆沙绿', bg: '#cce8cf', fg: '#2b3a2e' },
  dark: { label: '夜间', bg: '#1e1f22', fg: '#d0d0d0' },
  black: { label: '纯黑', bg: '#000000', fg: '#b8b8b8' },
};

interface SettingsValues {
  font: FontKey;
  fontSize: number; // px
  lineHeight: number; // 倍数
  paragraphGap: number; // em
  pageWidth: number; // px，仅电脑上有明显效果
  theme: ThemeKey;
  translationMode: TranslationMode;
  provider?: TranslationProvider;
  model?: string;
  annotateEnabled: boolean;
  vocabLevel: VocabLevel;
  vocabFreqThreshold: number; // 自定义词频排名阈值
}

export function resolveAiModel(model?: string): string {
  const trimmed = model?.trim();
  return trimmed ? trimmed : 'deepseek-chat';
}

export interface ResolveProviderInput {
  provider?: TranslationProvider | string;
  hasApiKey?: boolean;
  hasBaseUrl?: boolean;
  hasModel?: boolean;
}

/**
 * 兼容老用户与新用户：
 * - 已有明确 provider 保存值（google / ai / none）直接保留；
 * - 未保存 provider 但存在任意旧翻译设置（API Key / Base URL / Model）的老用户保持 'ai'；
 * - 本地完全没有任何翻译设置的新用户默认 'none'（未选择）。
 */
export function resolveTranslationProvider(input: ResolveProviderInput): TranslationProvider {
  const { provider, hasApiKey = false, hasBaseUrl = false, hasModel = false } = input;
  if (provider === 'ai') return 'ai';
  if (provider === 'google') return 'google';
  if (provider === 'none') return 'none';
  if (typeof provider === 'string' && provider.trim() !== '') return 'google';
  if (hasApiKey || hasBaseUrl || hasModel) return 'ai';
  return 'none';
}

interface ReaderSettings extends SettingsValues {
  update: (patch: Partial<SettingsValues>) => void;
}

/** 设置存在 localStorage（同步读取，打开页面不会闪一下默认样式） */
export const useReaderSettings = create<ReaderSettings>()(
  persist(
    (set) => ({
      font: 'serif',
      fontSize: 19,
      lineHeight: 1.8,
      paragraphGap: 0.8,
      pageWidth: 720,
      theme: 'sepia',
      translationMode: 'off',
      annotateEnabled: false,
      vocabLevel: 'cet4',
      vocabFreqThreshold: 5000,
      update: (patch) => set(patch),
    }),
    { name: 'reader-settings' },
  ),
);
