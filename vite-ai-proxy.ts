import dns from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';

const DNS_TIMEOUT_MS = 10_000;
const TOTAL_TIMEOUT_MS = 60_000;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_API_KEY_LEN = 512;
const MAX_MODEL_LEN = 128;
const MAX_MESSAGES_COUNT = 20;
const MAX_SINGLE_MESSAGE_CHARS = 32_000;
const MAX_TOTAL_MESSAGE_CHARS = 120_000;
const MAX_CONCURRENCY = 6;

const ALLOWED_TOP_KEYS = new Set([
  'model',
  'messages',
  'temperature',
  'max_tokens',
  'top_p',
  'stream',
  'response_format',
]);
const ALLOWED_MSG_KEYS = new Set(['role', 'content']);
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const ALLOWED_RESPONSE_FORMAT_TYPES = new Set(['json_object', 'text']);

export interface ValidatedEndpoint {
  url: URL;
  host: string;
  port: number;
  literalIp: string | null;
}

export class ProxyValidationError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, httpStatus = 400) {
    super(code);
    this.name = 'ProxyValidationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isBlockedIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  if (!o) return true;
  // 显式兼容例外：198.18.0.0/15 常用于本地代理软件的 Fake-IP 池；
  // 注意：开启系统代理且由代理远程解析 DNS 时，本机无法约束代理远端的目标 IP 解析边界。
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) {
    return false;
  }
  if (o[0] === 127) return true; // 127.0.0.0/8 loopback
  if (o[0] === 10) return true; // 10.0.0.0/8 private
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16.0.0/12 private
  if (o[0] === 192 && o[1] === 168) return true; // 192.168.0.0/16 private
  if (o[0] === 169 && o[1] === 254) return true; // 169.254.0.0/16 link-local
  if (o[0] === 0) return true; // 0.0.0.0/8 unspecified
  if (o[0] === 100 && (o[1] & 0b1100_0000) === 64) return true; // 100.64.0.0/10 CGNAT
  if (o[0] >= 224 && o[0] <= 239) return true; // 224.0.0.0/4 multicast
  if (o[0] === 255 && o[1] === 255 && o[2] === 255 && o[3] === 255) return true; // broadcast
  return false;
}

function expandIpv6ToWords(ip: string): number[] | null {
  const lower = ip.toLowerCase().split('%')[0];
  let work = lower;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(work.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const seg of full) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    words.push(parseInt(seg, 16));
  }
  return words;
}

export function isBlockedIpv6(ip: string): boolean {
  const words = expandIpv6ToWords(ip);
  if (!words) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // :: unspecified
  if (words.every((w) => w === 0)) return true;
  // ::1 loopback
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return true;
  // fc00::/7 ULA
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 multicast
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const version = net.isIP(clean);
  if (version === 4) return isBlockedIpv4(clean);
  if (version === 6) return isBlockedIpv6(clean);
  return true;
}

export function validateEndpointUrl(rawUrl: string): ValidatedEndpoint {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new ProxyValidationError('INVALID_URL');
  }
  const lowerRaw = trimmed.toLowerCase();
  if (lowerRaw.includes('%2e') || lowerRaw.includes('%2f') || lowerRaw.includes('\\')) {
    throw new ProxyValidationError('INVALID_PATH');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProxyValidationError('INVALID_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new ProxyValidationError('HTTPS_REQUIRED');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProxyValidationError('URL_CREDENTIALS_FORBIDDEN');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ProxyValidationError('URL_QUERY_OR_FRAGMENT_FORBIDDEN');
  }

  const rawPathMatch = /^https:\/\/[^/]+(\/[^?#]*)?$/i.exec(trimmed);
  const rawPath = rawPathMatch?.[1] ?? '/';
  for (const seg of rawPath.split('/')) {
    if (seg === '..' || seg === '.') {
      throw new ProxyValidationError('PATH_TRAVERSAL_FORBIDDEN');
    }
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (!normalizedPath.endsWith('/chat/completions')) {
    throw new ProxyValidationError('INVALID_ENDPOINT_PATH');
  }

  const port = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyValidationError('INVALID_PORT');
  }

  const rawHostname = parsed.hostname;
  const unbracketed =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;

  if (net.isIP(unbracketed) !== 0) {
    if (isBlockedIp(unbracketed)) {
      throw new ProxyValidationError('BLOCKED_HOST_IP');
    }
    return { url: parsed, host: unbracketed, port, literalIp: unbracketed };
  }

  const host = unbracketed.trim().replace(/\.+$/, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new ProxyValidationError('BLOCKED_HOST_DOMAIN');
  }

  return { url: parsed, host, port, literalIp: null };
}

export function validateApiKey(rawKey: unknown): string {
  if (rawKey === undefined || rawKey === null) return '';
  if (typeof rawKey !== 'string') {
    throw new ProxyValidationError('INVALID_API_KEY');
  }
  const trimmed = rawKey.trim();
  if (trimmed.length > MAX_API_KEY_LEN) {
    throw new ProxyValidationError('INVALID_API_KEY');
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new ProxyValidationError('INVALID_API_KEY');
    }
  }
  return trimmed;
}

export function validateAndReserializeAiBody(rawBody: string): string {
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    throw new ProxyValidationError('REQUEST_BODY_TOO_LARGE', 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ProxyValidationError('INVALID_REQUEST_BODY');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProxyValidationError('INVALID_REQUEST_BODY');
  }

  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new ProxyValidationError('UNKNOWN_BODY_FIELD');
    }
  }

  if (typeof obj.model !== 'string' || !obj.model.trim() || obj.model.trim().length > MAX_MODEL_LEN) {
    throw new ProxyValidationError('INVALID_MODEL');
  }

  if (obj.stream !== undefined) {
    if (typeof obj.stream !== 'boolean') {
      throw new ProxyValidationError('INVALID_STREAM');
    }
    if (obj.stream === true) {
      throw new ProxyValidationError('STREAM_NOT_ALLOWED');
    }
  }

  if (obj.temperature !== undefined) {
    if (
      typeof obj.temperature !== 'number' ||
      !Number.isFinite(obj.temperature) ||
      obj.temperature < 0 ||
      obj.temperature > 2
    ) {
      throw new ProxyValidationError('INVALID_TEMPERATURE');
    }
  }

  if (obj.top_p !== undefined) {
    if (
      typeof obj.top_p !== 'number' ||
      !Number.isFinite(obj.top_p) ||
      obj.top_p < 0 ||
      obj.top_p > 1
    ) {
      throw new ProxyValidationError('INVALID_TOP_P');
    }
  }

  if (obj.max_tokens !== undefined) {
    if (
      typeof obj.max_tokens !== 'number' ||
      !Number.isInteger(obj.max_tokens) ||
      obj.max_tokens < 1 ||
      obj.max_tokens > 32768
    ) {
      throw new ProxyValidationError('INVALID_MAX_TOKENS');
    }
  }

  let cleanResponseFormat: { type: 'json_object' | 'text' } | undefined;
  if (obj.response_format !== undefined) {
    if (
      typeof obj.response_format !== 'object' ||
      obj.response_format === null ||
      Array.isArray(obj.response_format)
    ) {
      throw new ProxyValidationError('INVALID_RESPONSE_FORMAT');
    }
    const rf = obj.response_format as Record<string, unknown>;
    const rfKeys = Object.keys(rf);
    if (rfKeys.length !== 1 || rfKeys[0] !== 'type' || typeof rf.type !== 'string' || !ALLOWED_RESPONSE_FORMAT_TYPES.has(rf.type)) {
      throw new ProxyValidationError('INVALID_RESPONSE_FORMAT');
    }
    cleanResponseFormat = { type: rf.type as 'json_object' | 'text' };
  }

  if (!Array.isArray(obj.messages) || obj.messages.length === 0 || obj.messages.length > MAX_MESSAGES_COUNT) {
    throw new ProxyValidationError('INVALID_MESSAGES');
  }

  const cleanMessages: Array<{ role: string; content: string }> = [];
  let totalChars = 0;
  for (const item of obj.messages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new ProxyValidationError('INVALID_MESSAGES');
    }
    const msg = item as Record<string, unknown>;
    for (const k of Object.keys(msg)) {
      if (!ALLOWED_MSG_KEYS.has(k)) {
        throw new ProxyValidationError('UNKNOWN_MESSAGE_FIELD');
      }
    }
    if (typeof msg.role !== 'string' || !ALLOWED_ROLES.has(msg.role) || typeof msg.content !== 'string') {
      throw new ProxyValidationError('INVALID_MESSAGES');
    }
    if (msg.content.length > MAX_SINGLE_MESSAGE_CHARS) {
      throw new ProxyValidationError('MESSAGE_TOO_LARGE');
    }
    totalChars += msg.content.length;
    if (totalChars > MAX_TOTAL_MESSAGE_CHARS) {
      throw new ProxyValidationError('MESSAGES_TOTAL_TOO_LARGE');
    }
    cleanMessages.push({ role: msg.role, content: msg.content });
  }

  const cleanBody: Record<string, unknown> = {
    model: obj.model,
    messages: cleanMessages,
  };
  if (obj.temperature !== undefined) cleanBody.temperature = obj.temperature;
  if (obj.max_tokens !== undefined) cleanBody.max_tokens = obj.max_tokens;
  if (obj.top_p !== undefined) cleanBody.top_p = obj.top_p;
  if (obj.stream !== undefined) cleanBody.stream = obj.stream;
  if (cleanResponseFormat !== undefined) cleanBody.response_format = cleanResponseFormat;

  return JSON.stringify(cleanBody);
}

export interface LookupRecord {
  address: string;
  family: number;
}

export interface AiProxyMiddlewareDeps {
  port: number;
  lookupAll?: (host: string) => Promise<LookupRecord[]>;
  httpsRequest?: typeof https.request;
  maxResponseBytes?: number;
  totalTimeoutMs?: number;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function isAllowedLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const lower = hostHeader.trim().toLowerCase();
  return (
    lower === `localhost:${port}` ||
    lower === `127.0.0.1:${port}` ||
    lower === `[::1]:${port}`
  );
}

function isAllowedLoopbackOrigin(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return false;
  const lower = originHeader.trim().toLowerCase();
  return (
    lower === `http://localhost:${port}` ||
    lower === `http://127.0.0.1:${port}` ||
    lower === `http://[::1]:${port}`
  );
}

async function resolveWithTimeout(
  host: string,
  lookupAll: (h: string) => Promise<LookupRecord[]>,
): Promise<LookupRecord[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupAll(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProxyValidationError('DNS_TIMEOUT', 504)), DNS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createAiProxyMiddleware(deps: AiProxyMiddlewareDeps) {
  const {
    port,
    lookupAll = (h: string) => dns.promises.lookup(h, { all: true }),
    httpsRequest = https.request,
    maxResponseBytes = MAX_RESPONSE_BODY_BYTES,
    totalTimeoutMs = TOTAL_TIMEOUT_MS,
  } = deps;

  let activeRequests = 0;

  return async function aiProxyMiddleware(
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> {
    if (req.url !== '/api/ai-proxy') {
      next();
      return;
    }

    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }

    if (!isAllowedLoopbackHost(req.headers.host, port)) {
      sendJson(res, 403, { error: 'FORBIDDEN_HOST' });
      return;
    }

    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!isAllowedLoopbackOrigin(origin, port)) {
      sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' });
      return;
    }

    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!/^application\/json(?:\s*;|$)/.test(contentType.trim())) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }

    if (activeRequests >= MAX_CONCURRENCY) {
      sendJson(res, 429, { error: 'TOO_MANY_REQUESTS' });
      return;
    }

    activeRequests++;
    let clientDisconnected = false;
    let upstreamReq: ReturnType<typeof https.request> | null = null;
    let cancelUpstreamPromise: (() => void) | null = null;

    const abortUpstream = () => {
      clientDisconnected = true;
      if (upstreamReq && !upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
      cancelUpstreamPromise?.();
    };

    // 仅在入站请求未完整接收即关闭，或响应未写完时客户端断开才中止上游；
    // 正常接收完入站请求体后的 req 'close' 不得误判为断开。
    const onReqClose = () => {
      if (!req.complete) {
        abortUpstream();
      }
    };
    const onResClose = () => {
      if (!res.writableFinished) {
        abortUpstream();
      }
    };
    req.on('close', onReqClose);
    res.on('close', onResClose);

    try {
      const rawEnvelope = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;

        req.on('data', (chunk: Buffer | string) => {
          if (done) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          size += buf.length;
          if (size > MAX_REQUEST_BODY_BYTES + 4096) {
            done = true;
            reject(new ProxyValidationError('REQUEST_BODY_TOO_LARGE', 413));
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (done) return;
          done = true;
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', () => {
          if (done) return;
          done = true;
          reject(new ProxyValidationError('CLIENT_READ_ERROR', 400));
        });
        req.on('aborted', () => {
          if (done) return;
          done = true;
          reject(new ProxyValidationError('CLIENT_ABORTED', 499));
        });
      });

      if (clientDisconnected) return;

      let envelope: unknown;
      try {
        envelope = JSON.parse(rawEnvelope);
      } catch {
        throw new ProxyValidationError('INVALID_ENVELOPE');
      }
      if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
        throw new ProxyValidationError('INVALID_ENVELOPE');
      }
      const envObj = envelope as Record<string, unknown>;
      if (typeof envObj.url !== 'string' || typeof envObj.body !== 'string') {
        throw new ProxyValidationError('INVALID_ENVELOPE');
      }

      const endpoint = validateEndpointUrl(envObj.url);
      const apiKey = validateApiKey(envObj.apiKey);
      const cleanBody = validateAndReserializeAiBody(envObj.body);

      let pinnedRecord: LookupRecord;
      if (endpoint.literalIp) {
        pinnedRecord = {
          address: endpoint.literalIp,
          family: net.isIP(endpoint.literalIp),
        };
      } else {
        const records = await resolveWithTimeout(endpoint.host, lookupAll);
        if (!Array.isArray(records) || records.length === 0) {
          throw new ProxyValidationError('DNS_NO_RECORDS', 502);
        }
        for (const rec of records) {
          if (isBlockedIp(rec.address)) {
            throw new ProxyValidationError('BLOCKED_RESOLVED_IP', 403);
          }
        }
        pinnedRecord = records[0];
      }

      if (clientDisconnected) return;

      const bodyBuffer = Buffer.from(cleanBody, 'utf8');
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Content-Length': bodyBuffer.length,
        Host: endpoint.port === 443 ? endpoint.host : `${endpoint.host}:${endpoint.port}`,
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(overallTimer);
          cancelUpstreamPromise = null;
          fn();
        };

        cancelUpstreamPromise = () => {
          finish(() => reject(new ProxyValidationError('CLIENT_ABORTED', 499)));
        };

        const overallTimer = setTimeout(() => {
          if (upstreamReq && !upstreamReq.destroyed) {
            upstreamReq.destroy();
          }
          finish(() => reject(new ProxyValidationError('REQUEST_TIMEOUT', 504)));
        }, totalTimeoutMs);

        const reqOptions: https.RequestOptions = {
          protocol: 'https:',
          hostname: endpoint.host,
          port: endpoint.port,
          path: endpoint.url.pathname,
          method: 'POST',
          headers,
          servername: endpoint.literalIp ? undefined : endpoint.host,
          rejectUnauthorized: true,
          lookup: ((_h: string, opts: unknown, cb?: unknown) => {
            const callback = (typeof opts === 'function' ? opts : cb) as (
              err: NodeJS.ErrnoException | null,
              address: string | LookupRecord[],
              family?: number,
            ) => void;
            const wantAll =
              typeof opts === 'object' &&
              opts !== null &&
              'all' in opts &&
              Boolean((opts as { all?: boolean }).all);
            if (wantAll) {
              callback(null, [pinnedRecord]);
            } else {
              callback(null, pinnedRecord.address, pinnedRecord.family);
            }
          }) as https.RequestOptions['lookup'],
        };

        upstreamReq = httpsRequest(reqOptions, (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          // 禁止重定向，非 2xx 不透传上游原始报错正文
          if (status < 200 || status >= 300) {
            upstreamRes.resume();
            finish(() => resolve({ status, body: '' }));
            return;
          }

          const respChunks: Buffer[] = [];
          let respSize = 0;

          upstreamRes.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            respSize += buf.length;
            if (respSize > maxResponseBytes) {
              upstreamRes.destroy();
              if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
              finish(() => reject(new ProxyValidationError('RESPONSE_BODY_TOO_LARGE', 502)));
              return;
            }
            respChunks.push(buf);
          });

          upstreamRes.on('end', () => {
            finish(() =>
              resolve({
                status,
                body: Buffer.concat(respChunks).toString('utf8'),
              }),
            );
          });

          upstreamRes.on('error', () => {
            finish(() => reject(new ProxyValidationError('RESPONSE_READ_ERROR', 502)));
          });
        });

        upstreamReq.on('error', () => {
          if (clientDisconnected) {
            finish(() => reject(new ProxyValidationError('CLIENT_ABORTED', 499)));
            return;
          }
          finish(() => reject(new ProxyValidationError('NETWORK_ERROR', 502)));
        });

        upstreamReq.write(bodyBuffer);
        upstreamReq.end();
      });

      if (!clientDisconnected) {
        sendJson(res, 200, result);
      }
    } catch (err) {
      if (clientDisconnected) return;
      if (err instanceof ProxyValidationError) {
        sendJson(res, err.httpStatus, { error: err.code });
      } else {
        sendJson(res, 502, { error: 'NETWORK_ERROR' });
      }
    } finally {
      req.off('close', onReqClose);
      res.off('close', onResClose);
      activeRequests--;
    }
  };
}
