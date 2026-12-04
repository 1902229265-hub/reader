const REQUEST_TIMEOUT_MS = 10_000;
export const GOOGLE_MAX_CHARS_PER_REQUEST = 1800;
export const GOOGLE_MAX_CHUNKS_PER_PARAGRAPH = 6;
export const GOOGLE_MAX_WORD_MEANING_CHARS = 12;
const CHUNK_INTERVAL_MS = 200;

const POS_ABBREV_MAP: Record<string, string> = {
  noun: 'n.',
  verb: 'v.',
  adjective: 'adj.',
  adverb: 'adv.',
  preposition: 'prep.',
  conjunction: 'conj.',
  pronoun: 'pron.',
  interjection: 'int.',
  abbreviation: 'abbr.',
};

export class FreeTranslateHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'FreeTranslateHttpError';
    this.status = status;
  }
}

export interface GoogleTestDeps {
  fetchFn?: typeof fetch;
  chunkIntervalMs?: number;
}

let googleTestDeps: GoogleTestDeps | null = null;

/** 仅用于隔离行为测试注入模拟 fetch 与分片间隔 */
export function setGoogleTestDepsForTests(deps: GoogleTestDeps | null): void {
  googleTestDeps = deps;
}

function createAbortError(message = '翻译请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function createTimeoutController(externalSignal?: AbortSignal): {
  controller: AbortController;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 将超长段落按句边界安全切分为不超过 GOOGLE_MAX_CHARS_PER_REQUEST 的片段；
 * 若超过 GOOGLE_MAX_CHUNKS_PER_PARAGRAPH（6 段）返回 null，直接拒译。
 */
export function splitTextForGoogle(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= GOOGLE_MAX_CHARS_PER_REQUEST) {
    return [trimmed];
  }

  const chunks: string[] = [];
  let offset = 0;

  while (offset < trimmed.length) {
    if (chunks.length >= GOOGLE_MAX_CHUNKS_PER_PARAGRAPH) {
      return null;
    }
    const remaining = trimmed.length - offset;
    if (remaining <= GOOGLE_MAX_CHARS_PER_REQUEST) {
      chunks.push(trimmed.slice(offset).trim());
      break;
    }

    const windowEnd = offset + GOOGLE_MAX_CHARS_PER_REQUEST;
    const slice = trimmed.slice(offset, windowEnd);
    // 优先在句末标点或空白处断开
    let cut = -1;
    const punctMatch = /[.!?。！？\n](?!.*[.!?。！？\n])/.exec(slice);
    if (punctMatch && punctMatch.index >= Math.floor(GOOGLE_MAX_CHARS_PER_REQUEST * 0.4)) {
      cut = punctMatch.index + 1;
    } else {
      const spaceIdx = slice.lastIndexOf(' ');
      if (spaceIdx >= Math.floor(GOOGLE_MAX_CHARS_PER_REQUEST * 0.4)) {
        cut = spaceIdx + 1;
      }
    }
    if (cut <= 0) {
      cut = GOOGLE_MAX_CHARS_PER_REQUEST;
    }

    const part = trimmed.slice(offset, offset + cut).trim();
    if (part) chunks.push(part);
    offset += cut;
    while (offset < trimmed.length && /\s/.test(trimmed[offset])) {
      offset++;
    }
  }

  return chunks.length <= GOOGLE_MAX_CHUNKS_PER_PARAGRAPH ? chunks : null;
}

async function translateSingleChunkWithGoogle(
  text: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw createAbortError();

  const url =
    `https://translate.googleapis.com/translate_a/single` +
    `?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;

  const fetchImpl = googleTestDeps?.fetchFn ?? fetch;
  const { controller, didTimeout, cleanup } = createTimeoutController(signal);

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new FreeTranslateHttpError(
        res.status,
        `当前翻译服务不可用（HTTP ${res.status}）`,
      );
    }

    // 严格按 Content-Type 与响应结构判定是否被拦截（如返回 HTML 验证码页），不依赖正文关键词
    const contentType = (res.headers?.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.includes('json') && !contentType.includes('javascript')) {
      throw new FreeTranslateHttpError(403, '当前翻译服务不可用（返回非 JSON 响应）');
    }

    const rawText = await res.text();
    const trimmedRaw = rawText.trimStart();
    if (!trimmedRaw || trimmedRaw.startsWith('<')) {
      throw new FreeTranslateHttpError(403, '当前翻译服务不可用（返回异常页面）');
    }

    let data: unknown;
    try {
      data = JSON.parse(trimmedRaw);
    } catch {
      throw new Error('当前翻译服务返回格式异常');
    }

    if (!Array.isArray(data) || !Array.isArray(data[0]) || data[0].length === 0) {
      throw new Error('当前翻译服务返回格式异常');
    }

    const parts: string[] = [];
    for (const seg of data[0] as unknown[]) {
      if (!Array.isArray(seg) || typeof seg[0] !== 'string') {
        throw new Error('当前翻译服务返回格式异常');
      }
      parts.push(seg[0]);
    }

    const translated = parts.join('').trim();
    if (!translated) {
      throw new Error('当前翻译服务返回了空译文');
    }
    return translated;
  } catch (err) {
    if (didTimeout()) {
      throw new Error('当前翻译服务请求超时（10 秒）');
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    throw err;
  } finally {
    cleanup();
  }
}

/** 谷歌非官方免费翻译适配器（实验性，无需密钥，单次上限 1800 字符、单段最多 6 分片） */
export async function translateWithGoogle(
  text: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw createAbortError();

  const chunks = splitTextForGoogle(text);
  if (chunks === null) {
    throw new Error(
      `段落过长（超过单段 ${GOOGLE_MAX_CHUNKS_PER_PARAGRAPH} 分片 / 约 ${GOOGLE_MAX_CHARS_PER_REQUEST * GOOGLE_MAX_CHUNKS_PER_PARAGRAPH} 字符上限），已跳过`,
    );
  }
  if (chunks.length === 0) {
    throw new Error('待翻译文本为空');
  }

  const intervalMs = googleTestDeps?.chunkIntervalMs ?? CHUNK_INTERVAL_MS;
  const translatedParts: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0 && intervalMs > 0) {
      await sleep(intervalMs, signal);
    }
    const part = await translateSingleChunkWithGoogle(chunks[i], signal);
    translatedParts.push(part);
  }

  return translatedParts.join('');
}

export interface GoogleWordGloss {
  pos: string;
  meaning: string;
  skip: boolean;
}

/**
 * Google 单词释义查询（仅发送单词，不发送句子）：
 * - 中文义项以 data[0] 普通译文为主；
 * - 词性取 data[1][0][0]；
 * - data[1][0][1] 词典义项仅在 data[0] 为空时作为回退；
 * - skip 仅保留三条：为空、与输入相同（忽略大小写）、不含中文。
 */
export async function lookupGoogleWordGloss(
  lemma: string,
  signal?: AbortSignal,
): Promise<GoogleWordGloss> {
  if (signal?.aborted) throw createAbortError();

  const word = lemma.trim().toLowerCase();
  if (!word) {
    return { pos: '', meaning: '', skip: true };
  }

  const url =
    `https://translate.googleapis.com/translate_a/single` +
    `?client=gtx&sl=en&tl=zh-CN&dt=t&dt=bd&q=${encodeURIComponent(word)}`;

  const fetchImpl = googleTestDeps?.fetchFn ?? fetch;
  const { controller, didTimeout, cleanup } = createTimeoutController(signal);

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new FreeTranslateHttpError(
        res.status,
        `当前翻译服务不可用（HTTP ${res.status}）`,
      );
    }

    const contentType = (res.headers?.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.includes('json') && !contentType.includes('javascript')) {
      throw new FreeTranslateHttpError(403, '当前翻译服务不可用（返回非 JSON 响应）');
    }

    const rawText = await res.text();
    const trimmedRaw = rawText.trimStart();
    if (!trimmedRaw || trimmedRaw.startsWith('<')) {
      throw new FreeTranslateHttpError(403, '当前翻译服务不可用（返回异常页面）');
    }

    let data: unknown;
    try {
      data = JSON.parse(trimmedRaw);
    } catch {
      throw new Error('当前翻译服务返回格式异常');
    }

    if (!Array.isArray(data) || !Array.isArray(data[0]) || data[0].length === 0) {
      throw new Error('当前翻译服务返回格式异常');
    }

    const primaryParts: string[] = [];
    for (const seg of data[0] as unknown[]) {
      if (!Array.isArray(seg) || typeof seg[0] !== 'string') {
        throw new Error('当前翻译服务返回格式异常');
      }
      primaryParts.push(seg[0]);
    }

    let pos = '';
    let dictFallback = '';
    if (Array.isArray(data[1]) && data[1].length > 0 && Array.isArray(data[1][0])) {
      const firstGroup = data[1][0] as unknown[];
      if (typeof firstGroup[0] === 'string') {
        const rawPos = firstGroup[0].trim().toLowerCase();
        pos = POS_ABBREV_MAP[rawPos] ?? rawPos.slice(0, 12);
      }
      if (Array.isArray(firstGroup[1])) {
        const terms = firstGroup[1]
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim());
        if (terms.length > 0) {
          dictFallback = terms[0];
        }
      }
    }

    const primaryMeaning = primaryParts.join('').trim();
    const rawMeaning = primaryMeaning || dictFallback;
    const meaning = rawMeaning.slice(0, GOOGLE_MAX_WORD_MEANING_CHARS).trim();

    // 仅三条 skip 规则：结果为空、与输入相同（忽略大小写）、不含中文
    if (
      !meaning ||
      meaning.toLowerCase() === word ||
      !/[\u4e00-\u9fff]/.test(meaning)
    ) {
      return { pos: '', meaning: '', skip: true };
    }

    return { pos, meaning, skip: false };
  } catch (err) {
    if (didTimeout()) {
      throw new Error('当前翻译服务请求超时（10 秒）');
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    throw err;
  } finally {
    cleanup();
  }
}
