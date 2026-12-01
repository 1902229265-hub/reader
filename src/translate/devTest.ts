import type { Paragraph } from '../core/types';
import {
  cancelAllTranslations,
  getCachedTranslation,
  getCachedTranslations,
  getTranslatorStatus,
  requestTranslation,
  resetTranslator,
  shouldSkipTranslation,
} from './translator';

export async function runDevTranslateTest(): Promise<void> {
  const samples: Paragraph[] = [
    {
      id: 'dev:0',
      html: '<p>It was a bright cold day in April, and the clocks were striking thirteen.</p>',
      text: 'It was a bright cold day in April, and the clocks were striking thirteen.',
      hash: 'dev-sample-1',
    },
    {
      id: 'dev:1',
      html: '<p>In TypeScript, use <code>Promise&lt;string&gt;</code> and keep formulas like E = mc^2 intact.</p>',
      text: 'In TypeScript, use Promise<string> and keep formulas like E = mc^2 intact.',
      hash: 'dev-sample-2',
    },
    {
      id: 'dev:2',
      html: '<p>DeepSeek provides an OpenAI-compatible API for streaming and JSON outputs.</p>',
      text: 'DeepSeek provides an OpenAI-compatible API for streaming and JSON outputs.',
      hash: 'dev-sample-3',
    },
  ];

  const skippedSamples: Paragraph[] = [
    { id: 'skip:0', html: '<p>   </p>', text: '   ', hash: 'dev-skip-empty' },
    { id: 'skip:1', html: '<p>这段中文包含 DeepSeek 但以中文为主。</p>', text: '这段中文包含 DeepSeek 但以中文为主。', hash: 'dev-skip-zh' },
    { id: 'skip:2', html: '<pre><code>const x = 1;</code></pre>', text: 'const x = 1;', hash: 'dev-skip-code' },
  ];

  console.log('[devTest] 跳过规则检查：', skippedSamples.map((p) => ({ id: p.id, skip: shouldSkipTranslation(p) })));

  const t0 = performance.now();
  // 同时对第 1 段发起两次请求，验证并发去重（Network 面板应只看到 1 个合并后的请求）
  const [r1, r1Dup, r2, r3] = await Promise.all([
    requestTranslation(samples[0], { priority: 'high' }),
    requestTranslation(samples[0], { priority: 'high' }),
    requestTranslation(samples[1], { priority: 'high' }),
    requestTranslation(samples[2], { priority: 'high' }),
  ]);
  const ms = Math.round(performance.now() - t0);

  console.log(`[devTest] 3 段批量翻译完成（${ms} ms），并发去重一致：${r1 === r1Dup}`);
  console.log('1:', r1);
  console.log('2:', r2);
  console.log('3:', r3);

  const cachedMap = await getCachedTranslations(samples.map((p) => p.hash));
  console.log('[devTest] bulkGet 缓存命中数：', cachedMap.size);
  console.log('[devTest] 当前状态：', getTranslatorStatus());
}

declare global {
  interface Window {
    __testTranslate?: typeof runDevTranslateTest;
    __translator?: {
      requestTranslation: typeof requestTranslation;
      getCachedTranslation: typeof getCachedTranslation;
      getCachedTranslations: typeof getCachedTranslations;
      cancelAllTranslations: typeof cancelAllTranslations;
      getTranslatorStatus: typeof getTranslatorStatus;
      resetTranslator: typeof resetTranslator;
    };
  }
}

window.__testTranslate = runDevTranslateTest;
window.__translator = {
  requestTranslation,
  getCachedTranslation,
  getCachedTranslations,
  cancelAllTranslations,
  getTranslatorStatus,
  resetTranslator,
};
