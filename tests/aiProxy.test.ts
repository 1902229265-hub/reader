import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import {
  createAiProxyMiddleware,
  isBlockedIp,
  validateAndReserializeAiBody,
  validateEndpointUrl,
} from '../vite-ai-proxy.ts';
import {
  buildChatCompletionsUrl,
  chatCompletion,
  setAiTransportForTests,
} from '../src/translate/deepseek.ts';
import {
  getConsecutiveFailuresForTests,
  getTranslatorStatus,
  requestTranslation,
  resetTranslator,
  setTranslatorDepsForTests,
} from '../src/translate/translator.ts';
import {
  hydrateChapterTranslations,
  setActiveTranslationConfig,
} from '../src/translate/useTranslation.ts';
import {
  createInitialDraft,
  saveAiConfigConsistently,
  updateAiDraft,
} from '../src/reader/aiConfigDraft.ts';

// ---- Mock HTTP helpers for Vite dev proxy tests ----

class MockReq extends EventEmitter {
  url = '/api/ai-proxy';
  method = 'POST';
  headers: Record<string, string> = {
    host: 'localhost:5173',
    origin: 'http://localhost:5173',
    'content-type': 'application/json; charset=utf-8',
  };
  complete = false;
}

class MockRes extends EventEmitter {
  statusCode = 200;
  headers = new Map<string, string>();
  body = '';
  writableEnded = false;
  writableFinished = false;
  destroyed = false;

  setHeader(k: string, v: string) {
    this.headers.set(k.toLowerCase(), v);
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit('finish');
    this.emit('close');
  }
}

function makeFakeUpstream(opts: {
  statusCode: number;
  responseChunks: string[];
  delayMs?: number;
  onDestroy?: () => void;
}) {
  return ((_reqOpts: unknown, cb: (res: IncomingMessage) => void) => {
    const upstreamReq = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      write: (b: Buffer) => void;
      end: () => void;
      destroy: () => void;
    };
    upstreamReq.destroyed = false;
    upstreamReq.write = () => {};
    upstreamReq.destroy = () => {
      if (upstreamReq.destroyed) return;
      upstreamReq.destroyed = true;
      opts.onDestroy?.();
    };
    upstreamReq.end = () => {
      setTimeout(() => {
        if (upstreamReq.destroyed) return;
        const upstreamRes = new EventEmitter() as EventEmitter & {
          statusCode: number;
          resume: () => void;
          destroy: () => void;
        };
        upstreamRes.statusCode = opts.statusCode;
        upstreamRes.resume = () => {};
        upstreamRes.destroy = () => {};
        cb(upstreamRes as unknown as IncomingMessage);
        for (const chunk of opts.responseChunks) {
          if (upstreamReq.destroyed) return;
          upstreamRes.emit('data', Buffer.from(chunk, 'utf8'));
        }
        if (!upstreamReq.destroyed) {
          upstreamRes.emit('end');
        }
      }, opts.delayMs ?? 15);
    };
    return upstreamReq as unknown as ClientRequest;
  }) as unknown as typeof import('node:https').request;
}

// =========================================================================
// 1. URL / IP / 白名单 / response_format / 请求与响应体上限校验
// =========================================================================

test('URL 与端点路径严格校验', () => {
  assert.equal(
    buildChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://api.siliconflow.cn/v1/chat/completions'),
    'https://api.siliconflow.cn/v1/chat/completions',
  );

  assert.throws(() => validateEndpointUrl('http://api.deepseek.com/chat/completions'));
  assert.throws(() => validateEndpointUrl('https://user:pass@api.deepseek.com/chat/completions'));
  assert.throws(() => validateEndpointUrl('https://api.deepseek.com/chat/completions?x=1'));
  assert.throws(() => validateEndpointUrl('https://api.deepseek.com/chat/completions#frag'));
  assert.throws(() => validateEndpointUrl('https://api.deepseek.com/v1/../chat/completions'));
  assert.throws(() => validateEndpointUrl('https://api.deepseek.com/v1/models'));
  assert.throws(() => validateEndpointUrl('https://localhost/chat/completions'));
  assert.throws(() => validateEndpointUrl('https://foo.internal/chat/completions'));
});

test('内网 IP、IPv4-mapped IPv6 与 Fake-IP 例外校验', () => {
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.1.1',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isBlockedIp(blocked), true, `Expected blocked IP: ${blocked}`);
  }
  assert.equal(isBlockedIp('198.18.0.1'), false, 'Fake-IP 198.18.0.0/15 exception');
  assert.equal(isBlockedIp('93.184.216.34'), false, 'Public IP allowed');
});

test('请求体白名单、response_format、未知字段与 stream:true 校验', () => {
  const okJson = validateAndReserializeAiBody(
    JSON.stringify({
      model: 'glm-4-flash-250414',
      messages: [{ role: 'user', content: 'Hello' }],
      temperature: 0.3,
      max_tokens: 128,
      response_format: { type: 'json_object' },
    }),
  );
  assert.equal(JSON.parse(okJson).response_format.type, 'json_object');

  assert.throws(() =>
    validateAndReserializeAiBody(
      JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    ),
  );
  assert.throws(() =>
    validateAndReserializeAiBody(
      JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        extra_field: 123,
      }),
    ),
  );
  assert.throws(() =>
    validateAndReserializeAiBody(
      JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        response_format: { type: 'json_object', schema: {} },
      }),
    ),
  );
  assert.throws(() =>
    validateAndReserializeAiBody(
      JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'a'.repeat(300 * 1024) }],
      }),
    ),
  );
});

// =========================================================================
// 2. Vite 开发代理：正常完成不误取消 vs 客户端提前断开中止上游 / 禁止重定向 / 响应体超限
// =========================================================================

test('开发代理：入站请求正常收完触发 req close 不得误取消上游', async () => {
  let upstreamDestroyed = false;
  const middleware = createAiProxyMiddleware({
    port: 5173,
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    httpsRequest: makeFakeUpstream({
      statusCode: 200,
      responseChunks: ['{"choices":[{"message":{"content":"OK"}}]}'],
      delayMs: 30,
      onDestroy: () => {
        upstreamDestroyed = true;
      },
    }),
  });

  const req = new MockReq();
  const res = new MockRes();
  const runPromise = middleware(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    () => {},
  );

  const envelope = JSON.stringify({
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    apiKey: 'fake-key-123',
    body: JSON.stringify({
      model: 'glm-4-flash-250414',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  req.emit('data', Buffer.from(envelope, 'utf8'));
  req.complete = true;
  req.emit('end');
  // Node 在入站体收完后会触发 req 'close'，此时 req.complete === true，绝不能中止上游
  req.emit('close');

  await runPromise;
  assert.equal(upstreamDestroyed, false);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const parsed = JSON.parse(res.body) as { status: number; body: string };
  assert.equal(parsed.status, 200);
  assert.ok(parsed.body.includes('"OK"'));
});

test('开发代理：客户端提前断开（res close 且未写完）必须中止上游', async () => {
  let upstreamDestroyed = false;
  const middleware = createAiProxyMiddleware({
    port: 5173,
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    httpsRequest: makeFakeUpstream({
      statusCode: 200,
      responseChunks: ['{"choices":[{"message":{"content":"LATE"}}]}'],
      delayMs: 120,
      onDestroy: () => {
        upstreamDestroyed = true;
      },
    }),
  });

  const req = new MockReq();
  const res = new MockRes();
  const runPromise = middleware(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    () => {},
  );

  const envelope = JSON.stringify({
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    apiKey: 'fake-key-123',
    body: JSON.stringify({
      model: 'glm-4-flash-250414',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  req.emit('data', Buffer.from(envelope, 'utf8'));
  req.complete = true;
  req.emit('end');

  await new Promise((r) => setTimeout(r, 20));
  // 模拟客户端在响应写完前主动断开
  res.emit('close');

  await runPromise;
  assert.equal(upstreamDestroyed, true);
});

test('开发代理：拦截 302 重定向与响应体超限', async () => {
  const redirectMw = createAiProxyMiddleware({
    port: 5173,
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    httpsRequest: makeFakeUpstream({
      statusCode: 302,
      responseChunks: ['redirect secret'],
      delayMs: 5,
    }),
  });
  const req1 = new MockReq();
  const res1 = new MockRes();
  const p1 = redirectMw(req1 as unknown as IncomingMessage, res1 as unknown as ServerResponse, () => {});
  req1.emit(
    'data',
    Buffer.from(
      JSON.stringify({
        url: 'https://api.deepseek.com/chat/completions',
        apiKey: 'fake-key',
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
      }),
    ),
  );
  req1.complete = true;
  req1.emit('end');
  await p1;
  assert.deepEqual(JSON.parse(res1.body), { status: 302, body: '' });

  const bigMw = createAiProxyMiddleware({
    port: 5173,
    maxResponseBytes: 64,
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    httpsRequest: makeFakeUpstream({
      statusCode: 200,
      responseChunks: ['x'.repeat(128)],
      delayMs: 5,
    }),
  });
  const req2 = new MockReq();
  const res2 = new MockRes();
  const p2 = bigMw(req2 as unknown as IncomingMessage, res2 as unknown as ServerResponse, () => {});
  req2.emit(
    'data',
    Buffer.from(
      JSON.stringify({
        url: 'https://api.deepseek.com/chat/completions',
        apiKey: 'fake-key',
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
      }),
    ),
  );
  req2.complete = true;
  req2.emit('end');
  await p2;
  assert.equal(res2.statusCode, 502);
  assert.equal(JSON.parse(res2.body).error, 'RESPONSE_BODY_TOO_LARGE');
});

// =========================================================================
// 3. 前端适配器：整体超时、外部取消、畸形响应安全处理
// =========================================================================

test('chatCompletion：整体超时、外部取消与畸形 JSON 安全报错', async () => {
  try {
    setAiTransportForTests(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );

    await assert.rejects(
      () =>
        chatCompletion({
          apiKey: 'fake-key',
          messages: [{ role: 'user', content: 'hi' }],
          timeoutMs: 30,
        }),
      /超时/,
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        chatCompletion({
          apiKey: 'fake-key',
          messages: [{ role: 'user', content: 'hi' }],
          signal: ac.signal,
          timeoutMs: 5000,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    setAiTransportForTests(async () => ({ status: 200, body: 'null' }));
    await assert.rejects(
      () =>
        chatCompletion({
          apiKey: 'fake-key',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      /接口返回格式异常/,
    );
  } finally {
    setAiTransportForTests(null);
  }
});

// =========================================================================
// 4. 草稿隔离、跨厂商切换清密钥与一致性保存回滚
// =========================================================================

test('跨厂商切换预设自动清空旧 apiKey 并递增 draftEpoch', () => {
  const init = createInitialDraft({
    provider: 'ai',
    apiKey: 'sk-old-deepseek-secret',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  });
  const switched = updateAiDraft(init, {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash-250414',
  });
  assert.equal(switched.apiKey, '');
  assert.equal(switched.keyClearedByOriginSwitch, true);
  assert.equal(switched.draftEpoch, 1);
});

test('一致性保存：部分失败回滚快照；回滚也失败则保持暂停状态', async () => {
  const prev = {
    provider: 'ai' as const,
    apiKey: 'old-key',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  };
  const next = {
    provider: 'ai' as const,
    apiKey: 'new-key',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash-250414',
  };

  let idbKey = prev.apiKey;
  let published = 0;
  const resRollback = await saveAiConfigConsistently(prev, next, {
    pauseAndCancel: () => {},
    persistIndexedDb: async (k) => {
      idbKey = k;
    },
    persistLocalSettings: (p) => {
      if (idbKey === 'new-key' && p === 'ai') throw new Error('localStorage full');
    },
    publishAndResume: () => {
      published++;
    },
    keepPausedOnRollbackFailure: () => {
      assert.fail('should not hit rollback failure');
    },
  });
  assert.equal(resRollback.ok, false);
  assert.equal(resRollback.rolledBack, true);
  assert.equal(idbKey, 'old-key');
  assert.equal(published, 1);

  let pausedReason = '';
  const resDoubleFail = await saveAiConfigConsistently(prev, next, {
    pauseAndCancel: () => {},
    persistIndexedDb: async () => {
      throw new Error('idb locked');
    },
    persistLocalSettings: () => {
      throw new Error('localStorage locked');
    },
    publishAndResume: () => {
      assert.fail('should not publish');
    },
    keepPausedOnRollbackFailure: (reason) => {
      pausedReason = reason;
    },
  });
  assert.equal(resDoubleFail.ok, false);
  assert.equal(resDoubleFail.rollbackFailed, true);
  assert.ok(pausedReason.includes('暂停'));
});

// =========================================================================
// 5. 切配置后旧异步缓存回填被 sessionEpoch 丢弃
// =========================================================================

test('hydrateChapterTranslations：切配置后丢弃旧配置迟到的缓存结果', async () => {
  try {
    setActiveTranslationConfig('ai', 'deepseek-chat');
    let resolveOldCache!: (m: Map<string, string>) => void;
    setTranslatorDepsForTests({
      getCachedTranslations: () =>
        new Promise((resolve) => {
          resolveOldCache = resolve;
        }),
    });

    const para = {
      id: 'c0:0',
      html: '<p>Hello world from old model.</p>',
      text: 'Hello world from old model.',
      hash: 'hash_epoch_test',
    };

    const hydratePromise = hydrateChapterTranslations([para]);
    // 在旧缓存返回前切换模型，递增 sessionEpoch
    setActiveTranslationConfig('ai', 'glm-4-flash-250414');
    resolveOldCache(new Map([['hash_epoch_test', '旧模型译文']]));
    await hydratePromise;

    // 再次用空缓存查询，确认新会话中未被旧模型译文污染
    let queriedModel = '';
    setTranslatorDepsForTests({
      getCachedTranslations: async (_hashes, _lang, model) => {
        queriedModel = model;
        return new Map();
      },
    });
    await hydrateChapterTranslations([para]);
    assert.equal(queriedModel, 'glm-4-flash-250414');
  } finally {
    setTranslatorDepsForTests(null);
  }
});

// =========================================================================
// 6. 批执行器异常兜底 & 熔断计数（AbortError 不计入，成功与重置清零）
// =========================================================================

test('批执行器：getSetting 或 saveTranslation 抛错时全部等待者正常结算', async () => {
  try {
    resetTranslator();
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      getSetting: async () => {
        throw new Error('IDB_READ_ERROR');
      },
    });

    const p1 = {
      id: 'c0:1',
      html: '<p>First test sentence here.</p>',
      text: 'First test sentence here.',
      hash: 'hash_err_getsetting',
    };
    await assert.rejects(() => requestTranslation(p1, { provider: 'ai' }), /IDB_READ_ERROR/);

    resetTranslator();
    setAiTransportForTests(async () => ({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ translations: ['测试译文'] }) } }],
      }),
    }));
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      saveTranslation: async () => {
        throw new Error('IDB_WRITE_ERROR');
      },
    });

    const p2 = {
      id: 'c0:2',
      html: '<p>Second test sentence here.</p>',
      text: 'Second test sentence here.',
      hash: 'hash_err_save',
    };
    await assert.rejects(() => requestTranslation(p2, { provider: 'ai' }), /IDB_WRITE_ERROR/);
  } finally {
    setAiTransportForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

test('熔断统计：用户取消不计入失败，连续 3 次服务失败触发熔断，重置清零', async () => {
  try {
    resetTranslator();
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      saveTranslation: async () => {},
      retryDelayMs: 0,
    });

    // 用户取消不计入失败次数
    setAiTransportForTests(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );
    const ac = new AbortController();
    const cancelP = requestTranslation(
      { id: 'c0:10', html: '<p>Cancel me now.</p>', text: 'Cancel me now.', hash: 'h_cancel' },
      { provider: 'ai', signal: ac.signal },
    );
    ac.abort();
    await assert.rejects(() => cancelP, (e: unknown) => e instanceof Error && e.name === 'AbortError');
    assert.equal(getConsecutiveFailuresForTests(), 0);
    assert.equal(getTranslatorStatus().state, 'ok');

    // 连续 3 次 500 触发熔断
    setAiTransportForTests(async () => ({ status: 500, body: '' }));
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() =>
        requestTranslation(
          {
            id: `c0:2${i}`,
            html: `<p>Server failure sample ${i}.</p>`,
            text: `Server failure sample ${i}.`,
            hash: `h_fail_${i}`,
          },
          { provider: 'ai' },
        ),
      );
    }
    assert.equal(getTranslatorStatus().state, 'blocked');

    // 重置恢复
    resetTranslator();
    assert.equal(getConsecutiveFailuresForTests(), 0);
    assert.equal(getTranslatorStatus().state, 'ok');
  } finally {
    setAiTransportForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});
