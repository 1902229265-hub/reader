export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

export const SETTING_DEEPSEEK_API_KEY = 'deepseekApiKey';
export const SETTING_DEEPSEEK_BASE_URL = 'deepseekBaseUrl';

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
  signal?: AbortSignal;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
  error?: {
    message?: unknown;
  };
}

function normalizeBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return DEFAULT_DEEPSEEK_BASE_URL;
  return trimmed.replace(/\/+$/, '');
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export async function chatCompletion(options: ChatCompletionOptions): Promise<string> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先填写 DeepSeek API Key');
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const model = options.model?.trim() || DEFAULT_DEEPSEEK_MODEL;
  const endpoint = `${baseUrl}/chat/completions`;

  const body: Record<string, unknown> = {
    model,
    messages: options.messages,
  };
  if (options.temperature !== undefined) {
    body.temperature = options.temperature;
  }
  if (options.maxTokens !== undefined) {
    body.max_tokens = options.maxTokens;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!response.ok) {
    let detail = '';
    try {
      const rawText = await response.text();
      if (rawText) {
        try {
          const parsed = JSON.parse(rawText) as ChatCompletionResponse;
          detail =
            typeof parsed.error?.message === 'string' && parsed.error.message.trim()
              ? parsed.error.message.trim()
              : rawText.trim();
        } catch {
          detail = rawText.trim();
        }
      }
    } catch {
      // 忽略读取错误响应体失败，保留 HTTP 状态信息
    }
    const safeDetail = redactSecret(detail, apiKey);
    const statusText = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    throw new Error(safeDetail ? `HTTP ${statusText}: ${safeDetail}` : `HTTP ${statusText}`);
  }

  const data = (await response.json()) as ChatCompletionResponse;
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('接口返回格式异常：未包含有效的回复内容');
  }

  return content;
}
