#!/usr/bin/env node
/**
 * 一次性脚本：从 ECDICT 完整 CSV 生成瘦身后的 public/data/wordlist.json
 * 用法：node scripts/build-wordlist.mjs D:\data\ecdict.csv
 * 零外部依赖，流式解析支持带引号与跨行字段的 RFC 4180 CSV。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(REPO_ROOT, 'public', 'data', 'wordlist.json');

const WORDLIST_VERSION = 1;
const MAX_RAW_BYTES = 2.5 * 1024 * 1024; // 2.5 MB

const TAG_BITS = {
  zk: 1 << 0,
  gk: 1 << 1,
  cet4: 1 << 2,
  cet6: 1 << 3,
  ky: 1 << 4,
  toefl: 1 << 5,
  ielts: 1 << 6,
  gre: 1 << 7,
};

const FORWARD_EXCHANGE_CODES = new Set(['p', 'd', 'i', '3', 's', 'r', 't']);
const PURE_ALPHA_RE = /^[a-z]+$/;

const csvPath = process.argv[2];
if (!csvPath) {
  console.error('用法: node scripts/build-wordlist.mjs <ecdict.csv路径>');
  process.exit(1);
}
if (!fs.existsSync(csvPath)) {
  console.error(`找不到文件: ${csvPath}`);
  process.exit(1);
}

/**
 * 流式 RFC 4180 CSV 解析器（支持引号内换行与 "" 转义）
 */
async function streamCsvRecords(filePath, onRecord) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  let row = [];
  let field = '';
  let inQuotes = false;
  let pendingQuote = false;

  for await (const chunk of stream) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (pendingQuote) {
        if (ch === '"') {
          field += '"';
          pendingQuote = false;
          continue;
        }
        inQuotes = false;
        pendingQuote = false;
      }

      if (inQuotes) {
        if (ch === '"') {
          pendingQuote = true;
        } else {
          field += ch;
        }
        continue;
      }

      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        // 忽略 CR，等 LF 触发行结束
      } else if (ch === '\n') {
        row.push(field);
        field = '';
        onRecord(row);
        row = [];
      } else {
        field += ch;
      }
    }
  }

  if (pendingQuote) {
    inQuotes = false;
    pendingQuote = false;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    onRecord(row);
  }
}

function encodeTagMask(tagStr) {
  if (!tagStr) return 0;
  let mask = 0;
  for (const part of tagStr.split(/\s+/)) {
    const bit = TAG_BITS[part];
    if (bit) mask |= bit;
  }
  return mask;
}

/** 与 src/vocab/lemma.ts 保持一致的规则兜底（仅当 raw JSON > 2.5MB 时用于安全裁剪） */
function ruleFallbackLemma(word, wordsObj) {
  const has = (cand) => Object.prototype.hasOwnProperty.call(wordsObj, cand);
  if (has(word)) return word;
  const len = word.length;
  if (len < 4) return word;

  if (word.endsWith('ies') && len > 4) {
    const c = word.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (word.endsWith('ves') && len > 4) {
    const c1 = word.slice(0, -3) + 'f';
    if (has(c1)) return c1;
    const c2 = word.slice(0, -3) + 'fe';
    if (has(c2)) return c2;
  }
  if (word.endsWith('es') && len > 4) {
    const stem = word.slice(0, -2);
    if (/(?:s|x|z|ch|sh|o)$/.test(stem) && has(stem)) return stem;
  }
  if (word.endsWith('s') && !word.endsWith('ss')) {
    const c = word.slice(0, -1);
    if (has(c)) return c;
  }
  if (word.endsWith('ied') && len > 4) {
    const c = word.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (word.endsWith('ed') && len > 4) {
    const stem = word.slice(0, -2);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }
  if (word.endsWith('ying') && len > 5) {
    const c = word.slice(0, -4) + 'ie';
    if (has(c)) return c;
  }
  if (word.endsWith('ing') && len > 5) {
    const stem = word.slice(0, -3);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }
  if (word.endsWith('ier') && len > 4) {
    const c = word.slice(0, -3) + 'y';
    if (has(c)) return c;
  }
  if (word.endsWith('iest') && len > 5) {
    const c = word.slice(0, -4) + 'y';
    if (has(c)) return c;
  }
  if (word.endsWith('er') && len > 4) {
    const stem = word.slice(0, -2);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }
  if (word.endsWith('est') && len > 5) {
    const stem = word.slice(0, -3);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      const undoubled = stem.slice(0, -1);
      if (has(undoubled)) return undoubled;
    }
    if (has(stem)) return stem;
    const withE = stem + 'e';
    if (has(withE)) return withE;
  }
  return word;
}

let isHeader = true;
let idxWord = 0;
let idxTag = 7;
let idxBnc = 8;
let idxFrq = 9;
let idxExchange = 10;

let totalRows = 0;
/** @type {Map<string, [number, number]>} */
const wordsMap = new Map();
/** @type {Map<string, Set<string>>} inflected -> candidate base words */
const lemmaCandidates = new Map();

function addCandidate(inflected, base) {
  if (!inflected || !base || inflected === base) return;
  if (!PURE_ALPHA_RE.test(inflected) || !PURE_ALPHA_RE.test(base)) return;
  let set = lemmaCandidates.get(inflected);
  if (!set) {
    set = new Set();
    lemmaCandidates.set(inflected, set);
  }
  set.add(base);
}

await streamCsvRecords(csvPath, (cols) => {
  if (isHeader) {
    isHeader = false;
    idxWord = cols.indexOf('word');
    idxTag = cols.indexOf('tag');
    idxBnc = cols.indexOf('bnc');
    idxFrq = cols.indexOf('frq');
    idxExchange = cols.indexOf('exchange');
    if (idxWord === -1 || idxTag === -1 || idxBnc === -1 || idxFrq === -1 || idxExchange === -1) {
      throw new Error(`CSV 缺少预期列名，当前表头: ${cols.join(', ')}`);
    }
    return;
  }

  totalRows++;
  const word = (cols[idxWord] || '').trim();
  if (!PURE_ALPHA_RE.test(word)) return;

  const tagMask = encodeTagMask(cols[idxTag] || '');
  const bnc = Number.parseInt(cols[idxBnc] || '0', 10) || 0;
  const frq = Number.parseInt(cols[idxFrq] || '0', 10) || 0;
  const rank = frq > 0 ? frq : bnc > 0 ? bnc : 0;

  if (tagMask !== 0 || rank > 0) {
    const prev = wordsMap.get(word);
    if (!prev) {
      wordsMap.set(word, [tagMask, rank]);
    } else {
      const mergedMask = prev[0] | tagMask;
      const mergedRank =
        prev[1] > 0 && rank > 0 ? Math.min(prev[1], rank) : prev[1] || rank;
      wordsMap.set(word, [mergedMask, mergedRank]);
    }
  }

  const exchange = (cols[idxExchange] || '').trim();
  if (!exchange) return;

  for (const part of exchange.split('/')) {
    const sep = part.indexOf(':');
    if (sep <= 0) continue;
    const code = part.slice(0, sep);
    const val = part.slice(sep + 1).trim();
    if (!val) continue;

    if (code === '0') {
      // 0:<lemma> 表示当前词的原型
      addCandidate(word, val);
    } else if (FORWARD_EXCHANGE_CODES.has(code)) {
      // p:/d:/i:/3:/s:/r:/t: 表示当前词的正向变形，反向建立 inflected -> word
      addCandidate(val, word);
    }
  }
});

// 构造排序后的词表对象 w
const wordsObj = {};
for (const word of Array.from(wordsMap.keys()).sort()) {
  wordsObj[word] = wordsMap.get(word);
}

// 比较两个候选原形的优先级：词频排名越小（越常见）越优先；其次标签更基础；最后按字典序
function compareBaseCandidates(a, b) {
  const ea = wordsMap.get(a);
  const eb = wordsMap.get(b);
  const ra = ea && ea[1] > 0 ? ea[1] : Number.MAX_SAFE_INTEGER;
  const rb = eb && eb[1] > 0 ? eb[1] : Number.MAX_SAFE_INTEGER;
  if (ra !== rb) return ra - rb;
  const ma = ea ? ea[0] : 0;
  const mb = eb ? eb[0] : 0;
  // 有最低位标签（更基础考试）优先
  const la = ma ? ma & -ma : Number.MAX_SAFE_INTEGER;
  const lb = mb ? mb & -mb : Number.MAX_SAFE_INTEGER;
  if (la !== lb) return la - lb;
  return a < b ? -1 : a > b ? 1 : 0;
}

const lemmasObj = {};
let conflictCount = 0;
const conflictExamples = [];
const interestingConflicts = new Set(['leaves', 'found', 'saw', 'fell', 'lay', 'rose', 'left', 'bound']);

for (const inflected of Array.from(lemmaCandidates.keys()).sort()) {
  // 仅保留目标原形在词表 w 中的候选
  const validBases = Array.from(lemmaCandidates.get(inflected)).filter((base) =>
    wordsMap.has(base),
  );
  if (validBases.length === 0) continue;

  validBases.sort(compareBaseCandidates);
  const chosen = validBases[0];
  lemmasObj[inflected] = chosen;

  if (validBases.length > 1) {
    conflictCount++;
    if (interestingConflicts.has(inflected) || conflictExamples.length < 8) {
      conflictExamples.push({
        inflected,
        chosen,
        candidates: validBases.map((b) => `${b}(rank=${wordsMap.get(b)?.[1] ?? 0})`),
      });
    }
  }
}

let payload = { v: WORDLIST_VERSION, w: wordsObj, l: lemmasObj };
let jsonStr = JSON.stringify(payload);
let prunedCount = 0;

if (Buffer.byteLength(jsonStr, 'utf8') > MAX_RAW_BYTES) {
  const prunedLemmas = {};
  for (const [inflected, base] of Object.entries(lemmasObj)) {
    // 若规则兜底即可推出完全一致的原形（且该变形不在 w 中以免规则直接返回自身），则可安全裁剪
    const ruleResult = ruleFallbackLemma(inflected, wordsObj);
    if (ruleResult === base) {
      prunedCount++;
    } else {
      prunedLemmas[inflected] = base;
    }
  }
  payload = { v: WORDLIST_VERSION, w: wordsObj, l: prunedLemmas };
  jsonStr = JSON.stringify(payload);
}

fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, jsonStr, 'utf8');

const rawBytes = Buffer.byteLength(jsonStr, 'utf8');
const gzipBytes = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 9 }).length;

console.log(`CSV 总行数: ${totalRows}`);
console.log(`保留词条数 (w): ${Object.keys(payload.w).length}`);
console.log(`词形映射数 (l): ${Object.keys(payload.l).length}${prunedCount > 0 ? `（已按规则安全裁剪 ${prunedCount} 条）` : ''}`);
console.log(`反向映射冲突数: ${conflictCount}`);
console.log('冲突解决示例（按词频排名更靠前优先）:');
for (const ex of conflictExamples.slice(0, 10)) {
  console.log(`  ${ex.inflected} -> ${ex.chosen}  [候选: ${ex.candidates.join(', ')}]`);
}
console.log(`输出文件: ${OUTPUT_PATH}`);
console.log(`JSON 原始大小: ${(rawBytes / 1024 / 1024).toFixed(2)} MB (${rawBytes} bytes)`);
console.log(`JSON gzip 大小: ${(gzipBytes / 1024).toFixed(1)} KB (${gzipBytes} bytes)`);
