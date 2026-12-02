import type { WordlistData } from './wordlist';

/**
 * 词形还原：
 * 1. 优先查词表中的 exchange 反向映射（精确还原不规则与常见变形）；
 * 2. 若未命中且该词本身不在词表中，使用简单后缀规则兜底（仅当还原后的候选原形在词表中时采纳）。
 */
export function lemmatize(word: string, wordlist: WordlistData): string {
  const lower = word.toLowerCase();

  const fromExchange = wordlist.lemmas.get(lower);
  if (fromExchange) return fromExchange;

  if (wordlist.words.has(lower)) return lower;

  const len = lower.length;
  if (len < 4) return lower;

  const has = (candidate: string): boolean => wordlist.words.has(candidate);

  // 复数 / 第三人称单数
  if (lower.endsWith('ies') && len > 4) {
    const c = lower.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (lower.endsWith('ves') && len > 4) {
    const c1 = lower.slice(0, -3) + 'f';
    if (has(c1)) return c1;
    const c2 = lower.slice(0, -3) + 'fe';
    if (has(c2)) return c2;
  }
  if (lower.endsWith('es') && len > 4) {
    const stem = lower.slice(0, -2);
    if (/(?:s|x|z|ch|sh|o)$/.test(stem) && has(stem)) return stem;
  }
  if (lower.endsWith('s') && !lower.endsWith('ss')) {
    const c = lower.slice(0, -1);
    if (has(c)) return c;
  }

  // 过去式 / 过去分词
  if (lower.endsWith('ied') && len > 4) {
    const c = lower.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (lower.endsWith('ed') && len > 4) {
    const stem = lower.slice(0, -2);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }

  // 现在分词 / 动名词
  if (lower.endsWith('ying') && len > 5) {
    const c = lower.slice(0, -4) + 'ie';
    if (has(c)) return c;
  }
  if (lower.endsWith('ing') && len > 5) {
    const stem = lower.slice(0, -3);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }

  // 比较级 / 最高级
  if (lower.endsWith('ier') && len > 4) {
    const c = lower.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (lower.endsWith('iest') && len > 5) {
    const c = lower.slice(0, -4) + 'y';
    if (has(c)) return c;
  }
  if (lower.endsWith('er') && len > 4) {
    const stem = lower.slice(0, -2);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }
  if (lower.endsWith('est') && len > 5) {
    const stem = lower.slice(0, -3);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }

  return lower;
}
