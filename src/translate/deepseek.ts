export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

export const SETTING_DEEPSEEK_API_KEY = 'deepseekApiKey';
export const SETTING_DEEPSEEK_BASE_URL = 'deepseekBaseUrl';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  apiKey: string;
  messages: ChatMessage[];
  baseUrl?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  responseFormat?: { type: 'json_object' | 'text' };
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class DeepSeekHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'DeepSeekHttpError';
    this.status = status;
  }
}

export interface AiProxyResult {
  status: number;
  body: string;
}

export type AiTransport = (params: {
  requestId: string;
  url: string;
  apiKey: string;
  body: string;
  signal: AbortSignal;
  timeoutMs: number;
}) => Promise<AiProxyResult>;

let customTransportForTests: AiTransport | null = null;

/** 仅用于隔离行为测试注入模拟传输层 */
export function setAiTransportForTests(transport: AiTransport | null): void {
  customTransportForTests = transport;
}

function createAbortError(message = '请求已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 严格校验并构造受限的 /chat/completions 端点 */
export function buildChatCompletionsUrl(baseUrl?: string): string {
  const raw = baseUrl?.trim() || DEFAULT_DEEPSEEK_BASE_URL;
  const lower = raw.toLowerCase();
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('\\')) {
    throw new Error('Base URL 包含非法路径字符');
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Base URL 格式无效，请输入完整的 https:// 地址');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('仅支持 https:// 协议的接口地址');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('接口地址不允许包含用户名或密码');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('接口地址不允许包含查询参数或锚点');
  }

  const rawPathMatch = /^https:\/\/[^/]+(\/[^?#]*)?$/i.exec(raw);
  const rawPath = rawPathMatch?.[1] ?? '/';
  for (const seg of rawPath.split('/')) {
    if (seg === '..' || seg === '.') {
      throw new Error('接口地址包含非法的路径穿越段');
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const finalPath = cleanPath.endsWith('/chat/completions')
    ? cleanPath
    : `${cleanPath}/chat/completions`;

  return `${parsed.origin}${finalPath}`;
}

/** 提取规范化 origin，用于跨服务商切换检测 */
export function extractBaseUrlOrigin(baseUrl?: string): string | null {
  const raw = baseUrl?.trim() || DEFAULT_DEEPSEEK_BASE_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function formatControlledHttpError(status: number): string {
  if (status === 400) return '请求参数不被该接口接受（HTTP 400），请检查模型名称与 Base URL';
  if (status === 401) return 'API Key 无效或已失效（HTTP 401）';
  if (status === 402) return '账户余额不足或额度已用尽（HTTP 402）';
  if (status === 403) return '无权访问该接口或模型（HTTP 403）';
  if (status === 404) return '接口地址或模型不存在（HTTP 404），请检查 Base URL 与模型名称';
  if (status === 413) return '请求内容超过大小限制（HTTP 413）';
  if (status === 429) return '请求过于频繁或触发限流（HTTP 429），请稍后重试';
  if (status >= 300 && status < 400) return `接口发生重定向（HTTP ${status}），出于安全策略已拦截`;
  if (status >= 500 && status < 600) return `服务商暂时不可用（HTTP ${status}），请稍后重试`;
  return `请求失败（HTTP ${status}）`;
}

function formatControlledProxyCode(code: string): string {
  switch (code) {
    case 'REQUEST_CANCELED':
    case 'CLIENT_ABORTED':
      return '请求已取消';
    case 'REQUEST_TIMEOUT':
    case 'DNS_TIMEOUT':
      return '请求超时，请检查网络连接后重试';
    case 'HTTPS_REQUIRED':
      return '仅支持 https:// 协议的接口地址';
    case 'URL_CREDENTIALS_FORBIDDEN':
      return '接口地址不允许包含用户名或密码';
    case 'URL_QUERY_OR_FRAGMENT_FORBIDDEN':
      return '接口地址不允许包含查询参数或锚点';
    case 'PATH_TRAVERSAL_FORBIDDEN':
    case 'INVALID_PATH':
    case 'INVALID_ENDPOINT_PATH':
      return '接口路径不合法，仅允许 /chat/completions 端点';
    case 'BLOCKED_HOST_IP':
    case 'BLOCKED_HOST_DOMAIN':
    case 'BLOCKED_RESOLVED_IP':
      return '目标地址受安全策略限制，禁止访问本机或内网地址';
    case 'INVALID_API_KEY':
      return 'API Key 包含非法控制字符或超出长度限制';
    case 'REQUEST_BODY_TOO_LARGE':
    case 'MESSAGE_TOO_LARGE':
    case 'MESSAGES_TOTAL_TOO_LARGE':
      return '单次请求文本过长，已超出安全上限';
    case 'RESPONSE_BODY_TOO_LARGE':
      return '服务商响应内容超出安全大小上限';
    case 'STREAM_NOT_ALLOWED':
    case 'UNKNOWN_BODY_FIELD':
    case 'UNKNOWN_MESSAGE_FIELD':
    case 'INVALID_RESPONSE_FORMAT':
    case 'INVALID_REQUEST_BODY':
    case 'INVALID_MODEL':
    case 'INVALID_MESSAGES':
      return '请求参数校验未通过';
    case 'TOO_MANY_REQUESTS':
      return '并发请求过多，请稍后重试';
    case 'CONNECT_FAILED':
    case 'DNS_LOOKUP_FAILED':
    case 'DNS_NO_RECORDS':
    case 'NETWORK_ERROR':
      return '无法连接到所选 AI 服务商，请检查网络或代理设置';
    case 'RESPONSE_READ_ERROR':
    case 'INVALID_RESPONSE_ENCODING':
      return '读取服务商响应失败，请稍后重试';
    default:
      return '请求失败，请检查网络与接口配置后重试';
  }
}

function createCombinedSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  controller: AbortController;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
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
  }, timeoutMs);

  return {
    controller,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function readResponseTextWithLimit(response: Response, limitBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limitBytes) {
      throw new Error(formatControlledProxyCode('RESPONSE_BODY_TOO_LARGE'));
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limitBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(formatControlledProxyCode('RESPONSE_BODY_TOO_LARGE'));
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

async function runViaTauriProxy(params: {
  requestId: string;
  url: string;
  apiKey: string;
  body: string;
  signal: AbortSignal;
}): Promise<AiProxyResult> {
  if (params.signal.aborted) {
    throw createAbortError();
  }

  const { invoke } = await import('@tauri-apps/api/core');

  return await new Promise<AiProxyResult>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener('abort', onAbort);
      fn();
    };

    const onAbort = () => {
      // 前端立即结束等待，并异步发出取消命令由 Rust 端中止上游连接
      void invoke('ai_chat_cancel', { requestId: params.requestId }).catch(() => {});
      finish(() => reject(createAbortError()));
    };

    params.signal.addEventListener('abort', onAbort, { once: true });

    invoke<AiProxyResult>('ai_chat_proxy', {
      requestId: params.requestId,
      url: params.url,
      apiKey: params.apiKey,
      body: params.body,
    })
      .then((res) => {
        finish(() => resolve(res));
      })
      .catch((err: unknown) => {
        const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
        if (code === 'REQUEST_CANCELED') {
          finish(() => reject(createAbortError()));
          return;
        }
        finish(() => reject(new Error(formatControlledProxyCode(code))));
      });
  });
}

async function runViaViteDevProxy(params: {
  url: string;
  apiKey: string;
  body: string;
  signal: AbortSignal;
}): Promise<AiProxyResult> {
  const response = await fetch('/api/ai-proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: params.url,
      apiKey: params.apiKey,
      body: params.body,
    }),
    signal: params.signal,
  });

  const text = await readResponseTextWithLimit(response, MAX_RESPONSE_BYTES + 4096);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('本地代理返回格式异常');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('本地代理返回格式异常');
  }

  const obj = parsed as { status?: unknown; body?: unknown; error?: unknown };
  if (!response.ok) {
    const code = typeof obj.error === 'string' ? obj.error : '';
    throw new Error(formatControlledProxyCode(code));
  }

  if (typeof obj.status !== 'number' || typeof obj.body !== 'string') {
    throw new Error('本地代理返回格式异常');
  }

  return { status: obj.status, body: obj.body };
}

async function runViaBrowserDirectFetch(params: {
  url: string;
  apiKey: string;
  body: string;
  signal: AbortSignal;
}): Promise<AiProxyResult> {
  let response: Response;
  try {
    response = await fetch(params.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: params.body,
      redirect: 'error',
      signal: params.signal,
    });
  } catch (err) {
    if (params.signal.aborted) {
      throw createAbortError();
    }
    if (err instanceof TypeError) {
      throw new Error(
        '网络请求失败：纯网页环境可能受浏览器跨域（CORS）限制，建议使用桌面端或确认该服务商支持浏览器直连',
      );
    }
    throw new Error('无法连接到所选 AI 服务商，请检查网络设置');
  }

  if (!response.ok) {
    return { status: response.status, body: '' };
  }

  const body = await readResponseTextWithLimit(response, MAX_RESPONSE_BYTES);
  return { status: response.status, body };
}

function parseCompletionContent(rawBody: string): string {
  let data: unknown;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw new Error('接口返回格式异常：响应不是有效的 JSON');
  }

  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  const first = choices[0];
  if (typeof first !== 'object' || first === null) {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  const content = (message as { content?: unknown }).content;
  if (typeof content !== 'string') {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  return content;
}

export async function chatCompletion(options: ChatCompletionOptions): Promise<string> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先填写 API Key');
  }
  for (let i = 0; i < apiKey.length; i++) {
    const code = apiKey.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error('API Key 包含非法控制字符');
    }
  }

  const endpoint = buildChatCompletionsUrl(options.baseUrl);
  const model = options.model?.trim() || DEFAULT_DEEPSEEK_MODEL;

  const payload: Record<string, unknown> = {
    model,
    messages: options.messages,
  };
  if (options.temperature !== undefined) payload.temperature = options.temperature;
  if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens;
  if (options.topP !== undefined) payload.top_p = options.topP;
  if (options.responseFormat !== undefined) payload.response_format = options.responseFormat;

  const bodyJson = JSON.stringify(payload);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { controller, didTimeout, cleanup } = createCombinedSignal(options.signal, timeoutMs);
  const requestId = generateRequestId();

  try {
    let result: AiProxyResult;

    if (customTransportForTests) {
      result = await customTransportForTests({
        requestId,
        url: endpoint,
        apiKey,
        body: bodyJson,
        signal: controller.signal,
        timeoutMs,
      });
    } else if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      result = await runViaTauriProxy({
        requestId,
        url: endpoint,
        apiKey,
        body: bodyJson,
        signal: controller.signal,
      });
    } else if (import.meta.env.DEV) {
      result = await runViaViteDevProxy({
        url: endpoint,
        apiKey,
        body: bodyJson,
        signal: controller.signal,
      });
    } else {
      result = await runViaBrowserDirectFetch({
        url: endpoint,
        apiKey,
        body: bodyJson,
        signal: controller.signal,
      });
    }

    if (result.status < 200 || result.status >= 300) {
      throw new DeepSeekHttpError(result.status, formatControlledHttpError(result.status));
    }

    if (new TextEncoder().encode(result.body).byteLength > MAX_RESPONSE_BYTES) {
      throw new Error(formatControlledProxyCode('RESPONSE_BODY_TOO_LARGE'));
    }

    return parseCompletionContent(result.body);
  } catch (err) {
    if (didTimeout()) {
      throw new Error(formatControlledProxyCode('REQUEST_TIMEOUT'));
    }
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw createAbortError();
    }
    if (err instanceof DeepSeekHttpError) {
      throw err;
    }
    if (err instanceof Error) {
      throw err;
    }
    throw new Error('请求失败，请稍后重试');
  } finally {
    cleanup();
  }
}
