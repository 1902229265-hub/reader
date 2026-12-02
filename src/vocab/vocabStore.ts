import { db } from '../core/db';
import type { VocabEntry } from '../core/types';

export interface AddWordInput {
  lemma: string;
  definition: string;
  pos?: string;
  contextSentence?: string;
  wordStartInSentence?: number;
  wordEndInSentence?: number;
  bookId?: string;
  mastered?: boolean;
}

function normalizeLemma(lemma: string): string {
  const key = lemma.trim().toLowerCase();
  if (!key) {
    throw new Error('生词 lemma 不能为空');
  }
  return key;
}

/** 加入生词本（用户主动保存，saved 置为 true，每次修改更新 updatedAt） */
export async function addWord(entry: AddWordInput): Promise<VocabEntry> {
  const word = normalizeLemma(entry.lemma);
  const now = Date.now();
  const existing = await db.vocab.get(word);

  const next: VocabEntry = {
    word,
    lemma: word,
    pos: entry.pos ?? existing?.pos,
    definition: entry.definition.trim(),
    contextSentence: entry.contextSentence ?? existing?.contextSentence,
    wordStartInSentence:
      entry.contextSentence !== undefined
        ? entry.wordStartInSentence
        : existing?.wordStartInSentence,
    wordEndInSentence:
      entry.contextSentence !== undefined ? entry.wordEndInSentence : existing?.wordEndInSentence,
    bookId: entry.bookId ?? existing?.bookId,
    saved: true,
    mastered: entry.mastered ?? existing?.mastered ?? false,
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  };

  await db.vocab.put(next);
  return next;
}

/** 标记或取消「已掌握」；对未加入生词本的词仅创建 saved: false 的记录，取消时删除临时记录 */
export async function setMastered(lemma: string, mastered: boolean): Promise<void> {
  const word = normalizeLemma(lemma);
  const now = Date.now();
  const existing = await db.vocab.get(word);

  if (existing) {
    if (!mastered && existing.saved !== true) {
      await db.vocab.delete(word);
      return;
    }
    await db.vocab.update(word, { mastered, updatedAt: now });
    return;
  }

  if (!mastered) return;

  await db.vocab.put({
    word,
    lemma: word,
    definition: '',
    saved: false,
    mastered: true,
    addedAt: now,
    updatedAt: now,
  });
}

/** 移出生词本：若该词已掌握则仅清除 saved 保留 mastered，否则直接删除记录 */
export async function unsaveWord(lemma: string): Promise<void> {
  const word = normalizeLemma(lemma);
  const existing = await db.vocab.get(word);
  if (!existing) return;

  if (existing.mastered) {
    await db.vocab.update(word, { saved: false, updatedAt: Date.now() });
  } else {
    await db.vocab.delete(word);
  }
}

/** 返回所有「已掌握」词的小写 lemma 集合（不受 saved 字段影响） */
export async function getKnownLemmas(): Promise<Set<string>> {
  const items = await db.vocab.filter((v) => v.mastered).toArray();
  return new Set(items.map((v) => v.word));
}

/** 列出「我的生词」（saved === true 且未掌握），按加入时间倒序 */
export async function listVocab(): Promise<VocabEntry[]> {
  const all = await db.vocab.orderBy('addedAt').reverse().toArray();
  return all.filter((v) => v.saved === true && !v.mastered);
}

/** 统计「我的生词」词数（与 listVocab 口径一致） */
export async function countSavedVocab(): Promise<number> {
  return db.vocab.filter((v) => v.saved === true && !v.mastered).count();
}

/** 列出所有「已掌握的词」（包括未加入生词本的），按 updatedAt 倒序 */
export async function listMastered(): Promise<VocabEntry[]> {
  const items = await db.vocab.filter((v) => v.mastered).toArray();
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

/** 直接删除指定词条（调试/清理用） */
export async function removeWord(lemma: string): Promise<void> {
  const word = normalizeLemma(lemma);
  await db.vocab.delete(word);
}
