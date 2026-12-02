import { findUnknownWords, type UnknownWord, type VocabLevel } from './annotate';
import {
  cancelAllGlosses,
  extractWordContexts,
  requestGlosses,
  type GlossResult,
} from './glossary';
import {
  buildAnnotatedHtml,
  extractDomText,
  extractParagraphTargets,
} from './htmlAnnotate';
import {
  addWord,
  getKnownLemmas,
  listVocab,
  removeWord,
  setMastered,
} from './vocabStore';
import { loadWordlist } from './wordlist';

const DEFAULT_VOCAB_TEXT =
  "Ephemeral phenomena don't always leave obvious traces, and Alice’s café notes mention model.fit, camelCase, NASA, well-known heuristics, and serendipitous discoveries.";

const DEFAULT_GLOSS_TEXT =
  'He sat quietly by the river bank watching the ephemeral mist. Dr. Smith noted that the central bank adopted an unconventional monetary policy, e.g. quantitative easing.';

export async function runDevVocabTest(
  text = DEFAULT_VOCAB_TEXT,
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

export async function runDevGlossTest(
  text = DEFAULT_GLOSS_TEXT,
  level: VocabLevel = 'cet4',
): Promise<GlossResult[]> {
  const wordlist = await loadWordlist();
  const known = await getKnownLemmas();
  const unknowns = findUnknownWords(text, level, known, wordlist);
  const contexts = extractWordContexts(text, unknowns);

  console.log(`[devGloss] 筛出 ${contexts.length} 个生词，开始请求语境释义…`);
  const t0 = performance.now();
  const results = await requestGlosses(
    contexts.map((c) => ({ surface: c.surface, lemma: c.lemma, sentence: c.sentence })),
    { priority: 'high' },
  );
  const ms = Math.round(performance.now() - t0);

  console.log(`[devGloss] 首次请求完成（${ms} ms）：`);
  console.table(
    contexts.map((c, i) => ({
      surface: c.surface,
      lemma: results[i].lemma,
      pos: results[i].pos,
      meaning: results[i].meaning,
      skip: results[i].skip,
      sentence: c.sentence,
    })),
  );

  // 演示同一个词在两个不同语境句子里的不同释义
  const polysemyInputs = [
    {
      surface: 'bank',
      lemma: 'bank',
      sentence: 'He sat quietly by the river bank watching the water flow.',
    },
    {
      surface: 'bank',
      lemma: 'bank',
      sentence: 'The central bank raised interest rates to curb inflation.',
    },
  ];
  const polysemy = await requestGlosses(polysemyInputs, { priority: 'high' });
  console.log('[devGloss] 同词不同句语境释义对比（bank）：');
  console.table(
    polysemyInputs.map((inp, i) => ({
      lemma: polysemy[i].lemma,
      pos: polysemy[i].pos,
      meaning: polysemy[i].meaning,
      sentence: inp.sentence,
    })),
  );

  // 验证第二次调用直接命中 IndexedDB 缓存（Network 面板应无新请求）
  const tCache = performance.now();
  await requestGlosses(polysemyInputs, { priority: 'high' });
  console.log(`[devGloss] 二次调用同批词耗时 ${Math.round(performance.now() - tCache)} ms（应命中缓存、无网络请求）`);

  // 演示生词本数据层操作（结束后自动清理演示词条）
  const demoSavedWord = '__demo_ephemeral';
  const demoUnsavedMastered = '__demo_mastered_only';
  try {
    await addWord({
      lemma: demoSavedWord,
      pos: 'adj.',
      definition: '短暂的；转瞬即逝的',
      contextSentence: 'He sat quietly by the river bank watching the ephemeral mist.',
      bookId: 'demo-book',
    });
    await setMastered(demoSavedWord, true);
    await setMastered(demoUnsavedMastered, true);

    const savedList = await listVocab();
    const knownAfter = await getKnownLemmas();
    console.log('[devGloss] 生词本验证：', {
      listVocabContainsSaved: savedList.some((v) => v.word === demoSavedWord),
      listVocabExcludesUnsavedMastered: !savedList.some((v) => v.word === demoUnsavedMastered),
      knownLemmasHasBoth:
        knownAfter.has(demoSavedWord) && knownAfter.has(demoUnsavedMastered),
    });
  } finally {
    await removeWord(demoSavedWord);
    await removeWord(demoUnsavedMastered);
  }

  return results;
}

export async function runDevAnnotateHtmlTest(
  html: string,
  level: VocabLevel = 'cet4',
  glossMap?: Record<string, string>,
): Promise<string> {
  const wordlist = await loadWordlist();
  const known = await getKnownLemmas();
  const parsed = extractDomText(html);
  const targets = extractParagraphTargets(parsed, level, known, wordlist);

  const glosses = targets.map((t) => {
    const manual = glossMap?.[t.lemma] ?? glossMap?.[t.surface.toLowerCase()];
    if (manual !== undefined) {
      return { pos: '', meaning: manual, skip: manual.trim() === '' };
    }
    return { pos: '', meaning: `释:${t.lemma}`, skip: false };
  });

  const built = buildAnnotatedHtml(parsed, targets, glosses);
  const annotated = built?.html ?? html;
  console.log('[devAnnotateHtml] fullText:', JSON.stringify(parsed.fullText));
  console.table(
    targets.map((t, i) => ({
      surface: t.surface,
      lemma: t.lemma,
      meaning: glosses[i].meaning,
      sentence: t.sentence,
    })),
  );
  console.log('[devAnnotateHtml] output HTML:', annotated);
  return annotated;
}

declare global {
  interface Window {
    __testVocab?: typeof runDevVocabTest;
    __testGloss?: typeof runDevGlossTest;
    __testAnnotateHtml?: typeof runDevAnnotateHtmlTest;
    __vocab?: {
      addWord: typeof addWord;
      setMastered: typeof setMastered;
      getKnownLemmas: typeof getKnownLemmas;
      listVocab: typeof listVocab;
      removeWord: typeof removeWord;
      requestGlosses: typeof requestGlosses;
      cancelAllGlosses: typeof cancelAllGlosses;
    };
  }
}

window.__testVocab = runDevVocabTest;
window.__testGloss = runDevGlossTest;
window.__testAnnotateHtml = runDevAnnotateHtmlTest;
window.__vocab = {
  addWord,
  setMastered,
  getKnownLemmas,
  listVocab,
  removeWord,
  requestGlosses,
  cancelAllGlosses,
};
