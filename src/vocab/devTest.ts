import { findUnknownWords, type UnknownWord, type VocabLevel } from './annotate';
import { loadWordlist } from './wordlist';

const DEFAULT_SAMPLE_TEXT =
  "Ephemeral phenomena don't always leave obvious traces, and Alice’s café notes mention model.fit, camelCase, NASA, well-known heuristics, and serendipitous discoveries.";

export async function runDevVocabTest(
  text = DEFAULT_SAMPLE_TEXT,
  level: VocabLevel = 'cet4',
  knownWords: string[] = [],
  customFreqThreshold = 5000,
): Promise<UnknownWord[]> {
  const t0 = performance.now();
  const wordlist = await loadWordlist();
  const loadMs = Math.round(performance.now() - t0);

  const knownSet = new Set(knownWords.map((w) => w.toLowerCase()));
  const t1 = performance.now();
  const unknowns = findUnknownWords(text, level, knownSet, wordlist, customFreqThreshold);
  const scanMs = (performance.now() - t1).toFixed(2);

  console.log(
    `[devVocab] 词表加载 ${loadMs} ms（${wordlist.words.size} 词），筛词耗时 ${scanMs} ms，水平=${level}，筛出 ${unknowns.length} 词：`,
  );
  console.table(unknowns);
  return unknowns;
}

declare global {
  interface Window {
    __testVocab?: typeof runDevVocabTest;
  }
}

window.__testVocab = runDevVocabTest;
