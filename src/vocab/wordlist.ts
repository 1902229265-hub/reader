import { getSetting, setSetting } from '../core/db';

export const WORDLIST_VERSION = 1;
const WORDLIST_URL = '/data/wordlist.json';
const WORDLIST_CACHE_KEY = 'vocab-wordlist-v1';

export const TAG_BITS = {
  zk: 1 << 0,
  gk: 1 << 1,
  cet4: 1 << 2,
  cet6: 1 << 3,
  ky: 1 << 4,
  toefl: 1 << 5,
  ielts: 1 << 6,
  gre: 1 << 7,
} as const;

export interface WordEntry {
  tagMask: number;
  rank: number;
}

export interface WordlistData {
  version: number;
  words: Map<string, WordEntry>;
  lemmas: Map<string, string>;
}

interface RawWordlist {
  v: number;
  w: Record<string, [number, number]>;
  l: Record<string, string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRawWordlist(raw: unknown): RawWordlist {
  if (!isPlainObject(raw)) {
    throw new Error('词表 JSON 格式无效：根节点不是对象');
  }
  if (raw.v !== WORDLIST_VERSION) {
    throw new Error(`词表版本不匹配：期望 ${WORDLIST_VERSION}，实际 ${String(raw.v)}`);
  }
  if (!isPlainObject(raw.w) || !isPlainObject(raw.l)) {
    throw new Error('词表 JSON 缺少有效的 w 或 l 字段');
  }

  const wordEntries = Object.entries(raw.w);
  if (wordEntries.length === 0) {
    throw new Error('词表 JSON 的 w 字段为空');
  }

  for (const [word, entry] of wordEntries) {
    if (
      !Array.isArray(entry) ||
      entry.length < 2 ||
      typeof entry[0] !== 'number' ||
      typeof entry[1] !== 'number'
    ) {
      throw new Error(`词表词条格式异常：${word}`);
    }
  }

  for (const [inflected, base] of Object.entries(raw.l)) {
    if (typeof base !== 'string' || base.length === 0) {
      throw new Error(`词表词形映射格式异常：${inflected}`);
    }
  }

  return raw as unknown as RawWordlist;
}

function hydrateWordlist(raw: RawWordlist): WordlistData {
  const words = new Map<string, WordEntry>();
  for (const [word, tuple] of Object.entries(raw.w)) {
    words.set(word, { tagMask: tuple[0], rank: tuple[1] });
  }

  const lemmas = new Map<string, string>();
  for (const [inflected, base] of Object.entries(raw.l)) {
    lemmas.set(inflected, base);
  }

  return { version: raw.v, words, lemmas };
}

let cachedWordlist: WordlistData | null = null;
let inflightLoad: Promise<WordlistData> | null = null;

async function fetchAndCacheWordlist(): Promise<WordlistData> {
  // 1. 先尝试从 IndexedDB 读取本地缓存
  try {
    const stored = await getSetting<unknown>(WORDLIST_CACHE_KEY);
    if (stored !== undefined) {
      const validated = validateRawWordlist(stored);
      return hydrateWordlist(validated);
    }
  } catch {
    // 缓存损坏或版本过期时忽略，回退到重新下载
  }

  // 2. 首次使用或缓存不可用时通过网络按需下载
  const response = await fetch(WORDLIST_URL);
  if (!response.ok) {
    throw new Error(`词表下载失败：HTTP ${response.status} ${response.statusText}`.trim());
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (err) {
    throw new Error(
      `词表响应不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 校验失败时直接抛错，不写入 IndexedDB
  const validated = validateRawWordlist(parsed);
  const data = hydrateWordlist(validated);

  try {
    await setSetting(WORDLIST_CACHE_KEY, validated);
  } catch {
    // 存储空间不足等原因导致写缓存失败时，不影响本次内存使用
  }

  return data;
}

/**
 * 按需懒加载词表：优先内存 -> IndexedDB -> fetch('/data/wordlist.json')。
 * 并发调用共享同一个加载 Promise。
 */
export function loadWordlist(): Promise<WordlistData> {
  if (cachedWordlist) {
    return Promise.resolve(cachedWordlist);
  }
  if (!inflightLoad) {
    inflightLoad = fetchAndCacheWordlist()
      .then((data) => {
        cachedWordlist = data;
        return data;
      })
      .finally(() => {
        inflightLoad = null;
      });
  }
  return inflightLoad;
}
