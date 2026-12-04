const REQUEST_TIMEOUT_MS = 10_000;

export class FreeTranslateHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'FreeTranslateHttpError';
    this.status = status;
  }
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

/** 谷歌免费翻译适配器（零跨域） */
export async function translateWithGoogle(
  text: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw createAbortError();

  const url =
    `https://translate.googleapis.com/translate_a/single` +
    `?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;

  const { controller, didTimeout, cleanup } = createTimeoutController(signal);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new FreeTranslateHttpError(
        res.status,
        `谷歌翻译请求失败（HTTP ${res.status}）`,
      );
    }

    const data: unknown = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('谷歌翻译返回格式异常');
    }

    const parts: string[] = [];
    for (const seg of data[0] as unknown[]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        parts.push(seg[0]);
      }
    }

    const translated = parts.join('').trim();
    if (!translated) {
      throw new Error('谷歌翻译返回了空译文');
    }
    return translated;
  } catch (err) {
    if (didTimeout()) {
      throw new Error('谷歌翻译请求超时（10 秒）');
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    throw err;
  } finally {
    cleanup();
  }
}
