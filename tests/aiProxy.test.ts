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
  setGoogleTestDepsForTests,
  splitTextForGoogle,
} from '../src/translate/freeProviders.ts';
import {
  GOOGLE_WORD_ONLY_SENTENCE_HASH,
  hashSentence,
  isMidSentenceProperNoun,
  requestGlosses,
  setGlossTestDepsForTests,
} from '../src/vocab/glossary.ts';
import {
  clearAnnotationsForOtherConfigs,
  getActiveAnnotationEngineKey,
  makeAnnotationKey,
  requestParagraphAnnotation,
  setActiveAnnotationProvider,
} from '../src/vocab/useAnnotation.ts';
import {
  hydrateChapterTranslations,
  requestParagraphTranslation,
  setActiveTranslationConfig,
} from '../src/translate/useTranslation.ts';
import { resolveTranslationProvider } from '../src/reader/useReaderSettings.ts';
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
    assert.equal(getConsecutiveFailuresForTests('ai'), 0);
    assert.equal(getTranslatorStatus('ai').state, 'ok');
  } finally {
    setAiTransportForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

// =========================================================================
// 7. Google 非官方翻译整改：新老用户兼容、双边熔断隔离、不入缓存、切引擎重译
// =========================================================================

test('resolveTranslationProvider：新用户与三类老用户兼容', () => {
  // (a) 全新用户：无任何翻译设置 -> 未选择
  assert.equal(resolveTranslationProvider({}), 'none');
  // (b) 只有 API Key / Base URL / Model 的旧用户 -> 保持 ai
  assert.equal(resolveTranslationProvider({ hasApiKey: true }), 'ai');
  assert.equal(resolveTranslationProvider({ hasBaseUrl: true }), 'ai');
  assert.equal(resolveTranslationProvider({ hasModel: true }), 'ai');
  // (c) 已保存 provider 为 google 的用户 -> 保持 google
  assert.equal(resolveTranslationProvider({ provider: 'google', hasApiKey: true }), 'google');
  // (d) 已保存 provider 为 ai 的用户 -> 保持 ai
  assert.equal(resolveTranslationProvider({ provider: 'ai', hasApiKey: false }), 'ai');
});

test('新用户（未选择引擎）切到双语时不会发出任何翻译请求', async () => {
  let googleCalls = 0;
  let aiCalls = 0;
  try {
    resetTranslator();
    setActiveTranslationConfig('none');
    setGoogleTestDepsForTests({
      fetchFn: (async () => {
        googleCalls++;
        return new Response('[]', { status: 200 });
      }) as typeof fetch,
      chunkIntervalMs: 0,
    });
    setAiTransportForTests(async () => {
      aiCalls++;
      return { status: 200, body: '{}' };
    });

    const para = {
      id: 'c0:none',
      html: '<p>Hello world for unselected provider.</p>',
      text: 'Hello world for unselected provider.',
      hash: 'h_none_provider',
    };

    const res = await requestTranslation(para, { provider: 'none' });
    assert.equal(res, '');
    requestParagraphTranslation(para, 'high');
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(googleCalls, 0);
    assert.equal(aiCalls, 0);
  } finally {
    setGoogleTestDepsForTests(null);
    setAiTransportForTests(null);
    resetTranslator();
  }
});

test('双向熔断隔离：Google 429 不影响 AI，AI 401 不影响 Google', async () => {
  try {
    resetTranslator();
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      saveTranslation: async () => {},
      retryDelayMs: 0,
    });

    // 方向一：Google 连续 429 触发 Google 熔断后，AI 仍可正常发出并完成翻译
    setGoogleTestDepsForTests({
      fetchFn: (async () => new Response('rate limited', { status: 429 })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    setAiTransportForTests(async () => ({
      status: 200,
      body: JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ translations: ['AI 正常译文'] }) } }],
      }),
    }));

    await assert.rejects(() =>
      requestTranslation(
        { id: 'c1:0', html: '<p>Google rate limit test.</p>', text: 'Google rate limit test.', hash: 'h_g429' },
        { provider: 'google' },
      ),
    );
    assert.equal(getTranslatorStatus('google').state, 'blocked');
    assert.equal(getTranslatorStatus('ai').state, 'ok');

    const aiOut = await requestTranslation(
      { id: 'c1:1', html: '<p>AI still works.</p>', text: 'AI still works.', hash: 'h_ai_ok' },
      { provider: 'ai' },
    );
    assert.equal(aiOut, 'AI 正常译文');

    // 方向二：重置后让 AI 返回 401 熔断，Google 正文翻译仍可正常发出
    resetTranslator();
    setAiTransportForTests(async () => ({ status: 401, body: '' }));
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response(JSON.stringify([[['谷歌正常译文', 'Google still works.']]]), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })) as typeof fetch,
      chunkIntervalMs: 0,
    });

    await assert.rejects(() =>
      requestTranslation(
        { id: 'c1:2', html: '<p>AI auth failure.</p>', text: 'AI auth failure.', hash: 'h_ai401' },
        { provider: 'ai' },
      ),
    );
    assert.equal(getTranslatorStatus('ai').state, 'blocked');
    assert.equal(getTranslatorStatus('google').state, 'ok');

    const googleOut = await requestTranslation(
      { id: 'c1:3', html: '<p>Google still works.</p>', text: 'Google still works.', hash: 'h_g_ok' },
      { provider: 'google' },
    );
    assert.equal(googleOut, '谷歌正常译文');
  } finally {
    setGoogleTestDepsForTests(null);
    setAiTransportForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

test('Google 失败（429 / HTML 验证码页 / 非法 JSON / 超 6 分片）不入缓存，且正常含 sorry/captcha 译文不误杀', async () => {
  const savedWrites: string[] = [];
  try {
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      saveTranslation: async (h) => {
        savedWrites.push(h);
      },
      retryDelayMs: 0,
    });

    // 1. HTML 验证码页（按 Content-Type 与 '<' 判定）
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response('<html><body>Please verify</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    await assert.rejects(() =>
      requestTranslation(
        { id: 'c2:0', html: '<p>Blocked html response.</p>', text: 'Blocked html response.', hash: 'h_html' },
        { provider: 'google' },
      ),
    );

    // 2. 非法 JSON 结构
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    await assert.rejects(() =>
      requestTranslation(
        { id: 'c2:1', html: '<p>Malformed json response.</p>', text: 'Malformed json response.', hash: 'h_badjson' },
        { provider: 'google' },
      ),
    );

    // 3. 超过 6 分片直接拒译
    const hugeText = 'Word '.repeat(3000); // ~15000 chars > 6 * 1800
    assert.equal(splitTextForGoogle(hugeText), null);
    resetTranslator();
    await assert.rejects(() =>
      requestTranslation(
        { id: 'c2:2', html: `<p>${hugeText}</p>`, text: hugeText, hash: 'h_huge' },
        { provider: 'google' },
      ),
      /分片/,
    );
    assert.equal(savedWrites.length, 0);

    // 4. 合法 JSON 中包含 sorry / captcha 文本不应误杀
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response(JSON.stringify([[['抱歉，captcha 是一种验证码。', 'Sorry, captcha is a test.']]]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    const okText = await requestTranslation(
      { id: 'c2:3', html: '<p>Sorry, captcha is a test.</p>', text: 'Sorry, captcha is a test.', hash: 'h_sorry_ok' },
      { provider: 'google' },
    );
    assert.equal(okText, '抱歉，captcha 是一种验证码。');
    assert.deepEqual(savedWrites, ['h_sorry_ok']);
  } finally {
    setGoogleTestDepsForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

test('同一段落先用 Google 翻译，再切到 AI 引擎会使用不同缓存键重新请求', async () => {
  const cache = new Map<string, string>();
  let aiCallCount = 0;
  try {
    resetTranslator();
    setTranslatorDepsForTests({
      getCachedTranslation: async (h, lang, model) => cache.get(`${h}|${lang}|${model}`),
      saveTranslation: async (h, lang, model, text) => {
        cache.set(`${h}|${lang}|${model}`, text);
      },
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      retryDelayMs: 0,
    });
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response(JSON.stringify([[['谷歌旧译文', 'Same paragraph text.']]]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    setAiTransportForTests(async () => {
      aiCallCount++;
      return {
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ translations: ['AI 新译文'] }) } }],
        }),
      };
    });

    const para = {
      id: 'c3:0',
      html: '<p>Same paragraph text.</p>',
      text: 'Same paragraph text.',
      hash: 'h_switch_engine',
    };

    const first = await requestTranslation(para, { provider: 'google' });
    assert.equal(first, '谷歌旧译文');
    assert.equal(aiCallCount, 0);

    const second = await requestTranslation(para, { provider: 'ai', model: 'deepseek-chat' });
    assert.equal(second, 'AI 新译文');
    assert.equal(aiCallCount, 1);
  } finally {
    setGoogleTestDepsForTests(null);
    setAiTransportForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

test('切换下拉框重置熔断具备 2 秒冷却保护', async () => {
  try {
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () => new Response('', { status: 429 })) as typeof fetch,
      chunkIntervalMs: 0,
    });
    setTranslatorDepsForTests({
      getCachedTranslation: async () => undefined,
      saveTranslation: async () => {},
      retryDelayMs: 0,
    });

    await assert.rejects(() =>
      requestTranslation(
        { id: 'c4:0', html: '<p>Cooldown check one.</p>', text: 'Cooldown check one.', hash: 'h_cd1' },
        { provider: 'google' },
      ),
    );
    assert.equal(getTranslatorStatus('google').state, 'blocked');

    // 首次切换重置生效
    assert.equal(resetTranslator('google', { cooldownMs: 2000 }), true);
    assert.equal(getTranslatorStatus('google').state, 'ok');

    // 再次熔断后 2 秒内重复切换被冷却忽略
    await assert.rejects(() =>
      requestTranslation(
        { id: 'c4:1', html: '<p>Cooldown check two.</p>', text: 'Cooldown check two.', hash: 'h_cd2' },
        { provider: 'google' },
      ),
    );
    assert.equal(getTranslatorStatus('google').state, 'blocked');
    assert.equal(resetTranslator('google', { cooldownMs: 2000 }), false);
    assert.equal(getTranslatorStatus('google').state, 'blocked');
  } finally {
    setGoogleTestDepsForTests(null);
    setTranslatorDepsForTests(null);
    resetTranslator();
  }
});

// =========================================================================
// 8. Google 生词单词释义：同词只查一次、失败不缓存、熔断隔离、AI 路径一致
// =========================================================================

test('Google 生词释义：同一 lemma 在不同句子中只请求一次（word-only 缓存与去重）', async () => {
  const glossCache = new Map<string, { lemma: string; sentenceHash: string; model: string; targetLang: string; pos: string; meaning: string; skip: boolean; createdAt: number }>();
  let googleCalls = 0;

  try {
    resetTranslator();
    setGlossTestDepsForTests({
      getCachedGloss: async (key) => glossCache.get(key.join('|')),
      saveGloss: async (rec) => {
        glossCache.set([rec.lemma, rec.sentenceHash, rec.model, rec.targetLang].join('|'), rec);
      },
      googleIntervalMs: 0,
      retryDelayMs: 0,
    });
    setGoogleTestDepsForTests({
      fetchFn: (async () => {
        googleCalls++;
        return new Response(
          JSON.stringify([
            [['短暂的', 'ephemeral']],
            [['adjective', ['短命的', '短暂的']]],
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
      chunkIntervalMs: 0,
    });

    const first = await requestGlosses(
      [
        { surface: 'ephemeral', lemma: 'ephemeral', sentence: 'Fame is ephemeral.', wordStartInSentence: 8 },
        { surface: 'ephemeral', lemma: 'ephemeral', sentence: 'Trends are ephemeral too.', wordStartInSentence: 11 },
      ],
      { provider: 'google' },
    );

    assert.equal(googleCalls, 1);
    assert.equal(first[0].meaning, '短暂的');
    assert.equal(first[0].pos, 'adj.');
    assert.equal(first[1].meaning, '短暂的');
    // 确认缓存键使用 'word-only' 与 'google-free'
    assert.ok(glossCache.has(`ephemeral|${GOOGLE_WORD_ONLY_SENTENCE_HASH}|google-free|简体中文`));

    // 第三个不同句子再次查询：直接命中缓存，不发新请求
    const third = await requestGlosses(
      [{ surface: 'ephemeral', lemma: 'ephemeral', sentence: 'An ephemeral sunset.', wordStartInSentence: 3 }],
      { provider: 'google' },
    );
    assert.equal(googleCalls, 1);
    assert.equal(third[0].meaning, '短暂的');
  } finally {
    setGlossTestDepsForTests(null);
    setGoogleTestDepsForTests(null);
    resetTranslator();
  }
});

test('Google 生词释义：429 / HTML 验证码 / 非法结构 / 超每分钟限额均不写入缓存', async () => {
  const writes: string[] = [];
  try {
    setGlossTestDepsForTests({
      getCachedGloss: async () => undefined,
      saveGloss: async (rec) => {
        writes.push(rec.lemma);
      },
      googleIntervalMs: 0,
      retryDelayMs: 0,
      googleMaxPerMinute: 1,
    });

    // 1. 429 限流不入缓存
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () => new Response('', { status: 429 })) as typeof fetch,
    });
    await assert.rejects(() =>
      requestGlosses(
        [{ surface: 'ubiquitous', lemma: 'ubiquitous', sentence: 'Phones are ubiquitous.' }],
        { provider: 'google' },
      ),
    );

    // 2. HTML 验证码页不入缓存
    resetTranslator();
    setGlossTestDepsForTests({
      getCachedGloss: async () => undefined,
      saveGloss: async (rec) => {
        writes.push(rec.lemma);
      },
      googleIntervalMs: 0,
      retryDelayMs: 0,
      googleMaxPerMinute: 5,
    });
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response('<html>verify</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })) as typeof fetch,
    });
    await assert.rejects(() =>
      requestGlosses(
        [{ surface: 'serendipity', lemma: 'serendipity', sentence: 'Pure serendipity.' }],
        { provider: 'google' },
      ),
    );

    // 3. 非法 JSON 结构不入缓存
    resetTranslator();
    setGoogleTestDepsForTests({
      fetchFn: (async () =>
        new Response(JSON.stringify({ bad: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    await assert.rejects(() =>
      requestGlosses(
        [{ surface: 'laconic', lemma: 'laconic', sentence: 'A laconic reply.' }],
        { provider: 'google' },
      ),
    );

    assert.equal(writes.length, 0);
  } finally {
    setGlossTestDepsForTests(null);
    setGoogleTestDepsForTests(null);
    resetTranslator();
  }
});

test('Google 生词释义熔断后切换到 AI，生词释义仍可正常请求', async () => {
  try {
    resetTranslator();
    setGlossTestDepsForTests({
      getCachedGloss: async () => undefined,
      saveGloss: async () => {},
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      googleIntervalMs: 0,
      retryDelayMs: 0,
    });
    setGoogleTestDepsForTests({
      fetchFn: (async () => new Response('', { status: 429 })) as typeof fetch,
    });
    setAiTransportForTests(async () => ({
      status: 200,
      body: JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [{ id: 0, pos: 'adj.', meaning: '无处不在的' }],
              }),
            },
          },
        ],
      }),
    }));

    await assert.rejects(() =>
      requestGlosses(
        [{ surface: 'ubiquitous', lemma: 'ubiquitous', sentence: 'Sensors are ubiquitous.' }],
        { provider: 'google' },
      ),
    );
    assert.equal(getTranslatorStatus('google').state, 'blocked');
    assert.equal(getTranslatorStatus('ai').state, 'ok');

    const aiRes = await requestGlosses(
      [{ surface: 'ubiquitous', lemma: 'ubiquitous', sentence: 'Sensors are ubiquitous.' }],
      { provider: 'ai' },
    );
    assert.equal(aiRes[0].meaning, '无处不在的');
    assert.equal(aiRes[0].skip, false);
  } finally {
    setGlossTestDepsForTests(null);
    setGoogleTestDepsForTests(null);
    setAiTransportForTests(null);
    resetTranslator();
  }
});

test('未选择引擎时开启生词注释不发任何请求；切换引擎后标注键隔离重算', async () => {
  let googleCalls = 0;
  let aiCalls = 0;
  try {
    resetTranslator();
    setActiveAnnotationProvider('none');
    setGoogleTestDepsForTests({
      fetchFn: (async () => {
        googleCalls++;
        return new Response('[]', { status: 200 });
      }) as typeof fetch,
    });
    setAiTransportForTests(async () => {
      aiCalls++;
      return { status: 200, body: '{}' };
    });

    const empty = await requestGlosses(
      [{ surface: 'ephemeral', lemma: 'ephemeral', sentence: 'Fame is ephemeral.' }],
      { provider: 'none' },
    );
    assert.deepEqual(empty, []);

    requestParagraphAnnotation(
      { id: 'c0:ann', html: '<p>Fame is ephemeral.</p>', text: 'Fame is ephemeral.', hash: 'h_ann_none' },
      'high',
      'cet4',
      5000,
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(googleCalls, 0);
    assert.equal(aiCalls, 0);

    // 切换引擎时标注键包含不同引擎标识，并能清除旧引擎状态
    setActiveAnnotationProvider('google');
    const googleKey = makeAnnotationKey('h_same', 'cet4', 5000);
    assert.equal(getActiveAnnotationEngineKey(), 'google-free');

    setActiveAnnotationProvider('ai');
    const aiKey = makeAnnotationKey('h_same', 'cet4', 5000);
    assert.equal(getActiveAnnotationEngineKey(), 'deepseek-chat');
    assert.notEqual(googleKey, aiKey);
    clearAnnotationsForOtherConfigs('cet4', 5000, getActiveAnnotationEngineKey());
  } finally {
    setGoogleTestDepsForTests(null);
    setAiTransportForTests(null);
    resetTranslator();
  }
});

test('Google 释义 skip 判定：相同词 / 纯英文 / 句中专有名词均跳过', async () => {
  let googleCalls = 0;
  try {
    resetTranslator();
    setGlossTestDepsForTests({
      getCachedGloss: async () => undefined,
      saveGloss: async () => {},
      googleIntervalMs: 0,
      retryDelayMs: 0,
    });

    // 输入侧专有名词（句中非句首首字母大写）：不发请求直接 skip
    assert.equal(isMidSentenceProperNoun('London', 'In London today.', 3), true);
    assert.equal(isMidSentenceProperNoun('London', 'London is big.', 0), false);
    setGoogleTestDepsForTests({
      fetchFn: (async () => {
        googleCalls++;
        return new Response(JSON.stringify([[['TensorFlow', 'tensorflow']]]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const properRes = await requestGlosses(
      [{ surface: 'London', lemma: 'london', sentence: 'In London today.', wordStartInSentence: 3 }],
      { provider: 'google' },
    );
    assert.equal(googleCalls, 0);
    assert.equal(properRes[0].skip, true);

    // 返回与输入相同或纯英文字母 -> skip: true
    const sameRes = await requestGlosses(
      [{ surface: 'tensorflow', lemma: 'tensorflow', sentence: 'tensorflow is a library.', wordStartInSentence: 0 }],
      { provider: 'google' },
    );
    assert.equal(googleCalls, 1);
    assert.equal(sameRes[0].skip, true);
  } finally {
    setGlossTestDepsForTests(null);
    setGoogleTestDepsForTests(null);
    resetTranslator();
  }
});

test('老用户兼容：provider 为 ai 时生词注释的请求路径与缓存键与改动前完全一致', async () => {
  const savedKeys: string[] = [];
  let aiPayloadBody = '';

  try {
    resetTranslator();
    setGlossTestDepsForTests({
      getCachedGloss: async () => undefined,
      saveGloss: async (rec) => {
        savedKeys.push([rec.lemma, rec.sentenceHash, rec.model, rec.targetLang].join('|'));
      },
      getSetting: async (k) => (k === 'deepseekApiKey' ? 'fake-key' : 'https://api.deepseek.com'),
      retryDelayMs: 0,
    });
    setAiTransportForTests(async ({ body }) => {
      aiPayloadBody = body;
      return {
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ id: 0, pos: 'n.', meaning: '河岸' }],
                }),
              },
            },
          ],
        }),
      };
    });

    const sentence = 'We sat by the river bank.';
    const res = await requestGlosses(
      [{ surface: 'bank', lemma: 'bank', sentence, wordStartInSentence: 20 }],
      { provider: 'ai' },
    );

    assert.equal(res[0].meaning, '河岸');
    assert.equal(res[0].pos, 'n.');
    // 确认走的是 AI 批量 JSON 请求（含 response_format: json_object 与句子上下文）
    const reqJson = JSON.parse(aiPayloadBody) as {
      model: string;
      response_format?: { type?: string };
      messages: Array<{ content: string }>;
    };
    assert.equal(reqJson.model, 'deepseek-chat');
    assert.equal(reqJson.response_format?.type, 'json_object');
    assert.ok(reqJson.messages[1].content.includes(sentence));
    // 确认缓存键仍为 [lemma, hashSentence(sentence), 'deepseek-chat', '简体中文']
    assert.deepEqual(savedKeys, [`bank|${hashSentence(sentence)}|deepseek-chat|简体中文`]);
  } finally {
    setGlossTestDepsForTests(null);
    setAiTransportForTests(null);
    resetTranslator();
  }
});
