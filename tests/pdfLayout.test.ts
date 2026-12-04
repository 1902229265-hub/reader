import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PDF_LAYOUT_CONFIG,
  analyzePdfPages,
  isStandalonePageNumber,
  type PdfPageData,
  type PdfTextItem,
} from '../src/core/parsers/pdfLayout';
import { parseBookFile } from '../src/core/parsers/index';

function lineItem(str: string, x: number, y: number, width = str.length * 6, height = 12): PdfTextItem {
  return { str, x, y, width, height };
}

/** 构造极简合法 PDF 1.4 字节流（纯代码生成，无外部文件） */
function buildMinimalPdf(pageTexts: string[]): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // 1: Catalog, 2: Pages, 3: Helvetica Font
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(''); // 占位 2 0 obj (Pages)
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  let nextObj = 4;
  for (const text of pageTexts) {
    const contentObj = nextObj++;
    const pageObj = nextObj++;
    pageObjNums.push(pageObj);

    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = escaped
      ? `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`
      : '';
    objects.push(
      `${contentObj} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`,
    );
    objects.push(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
    );
  }

  const kids = pageObjNums.map((n) => `${n} 0 R`).join(' ');
  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageObjNums.length} >>\nendobj\n`;

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }

  const xrefPos = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  return new TextEncoder().encode(body);
}

/* ------------------------------------------------------------------ */
/* 第二层纯函数：版面分析行为测试                                       */
/* ------------------------------------------------------------------ */

test('pdfLayout：普通英文段落合并、行距分段与连字符断行', () => {
  const page: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [
      // 第一段（3 行，含行尾连字符 + 正常行距 16pt）
      lineItem('This is an extraor-', 60, 700, 460),
      lineItem('dinary day in the city and everyone', 60, 684, 460),
      lineItem('felt peaceful.', 60, 668, 120),
      // 第二段（行距 28pt > 16 * 1.38）
      lineItem('Another paragraph starts here', 60, 640, 460),
      lineItem('and continues on the next line.', 60, 624, 300),
    ],
  };

  const res = analyzePdfPages([page]);
  assert.equal(res.paragraphs.length, 2);
  assert.equal(
    res.paragraphs[0],
    'This is an extraordinary day in the city and everyone felt peaceful.',
  );
  assert.equal(res.paragraphs[1], 'Another paragraph starts here and continues on the next line.');
  assert.equal(res.suspectedTwoColumn, false);
});

test('pdfLayout：中文行内与跨行合并均不加多余空格', () => {
  const page: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [
      lineItem('你好', 60, 700, 24, 12),
      lineItem('世界', 90, 700, 24, 12), // 间距 6pt > 12*0.2，但两端为中文不补空格
      lineItem('今天天气很好。', 60, 684, 84, 12),
    ],
  };

  const res = analyzePdfPages([page]);
  assert.equal(res.paragraphs.length, 1);
  assert.equal(res.paragraphs[0], '你好世界今天天气很好。');
});

test('pdfLayout：缩进 + 上行句末标点视为新段落', () => {
  const page: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [
      lineItem('First paragraph line one fills the width', 60, 700, 460, 12),
      lineItem('and ends with a period at the full line end.', 60, 684, 460, 12),
      // 行距仍是 16pt，但缩进了 24pt（> 12 * 1.2）且上行句末有句号
      lineItem('Second paragraph starts indented.', 84, 668, 300, 12),
    ],
  };

  const res = analyzePdfPages([page]);
  assert.equal(res.paragraphs.length, 2);
  assert.equal(res.paragraphs[1], 'Second paragraph starts indented.');
});

test('pdfLayout：去除重复页眉页脚与单独页码，但保留章节标题与目录行', () => {
  const pages: PdfPageData[] = [1, 2, 3, 4].map((p) => ({
    pageNumber: p,
    width: 600,
    height: 800,
    items: [
      // 顶部 10%（y >= 720）重复页眉（含变化数字）
      lineItem(`My Book Title - ${p}`, 200, 760, 140, 10),
      // 正文区：第 1 页放目录行（不应被当页码删），第 2 页放章节标题（即使靠近顶部也不删）
      ...(p === 1
        ? [lineItem('Chapter 1 Introduction .......... 12', 60, 740, 320, 12)]
        : p === 2
          ? [lineItem('Chapter 2 Deep Dive', 60, 735, 180, 14)]
          : []),
      lineItem(`Body content on page ${p}.`, 60, 500, 300, 12),
      // 底部 10%（y <= 80）单独成行页码（多种格式）
      lineItem(
        p === 1 ? '1' : p === 2 ? 'ii' : p === 3 ? 'Page 3' : '第 4 页',
        290,
        40,
        40,
        10,
      ),
    ],
  }));

  const res = analyzePdfPages(pages);
  assert.ok(res.removedHeaderFooterCount >= 8);
  assert.ok(!res.paragraphs.some((t) => t.includes('My Book Title')));
  assert.ok(res.paragraphs.some((t) => t.includes('Chapter 1 Introduction .......... 12')));
  assert.ok(res.paragraphs.some((t) => t === 'Chapter 2 Deep Dive'));
  assert.equal(isStandalonePageNumber('Chapter 1 .......... 12'), false);
  assert.equal(isStandalonePageNumber('Page 12'), true);
  assert.equal(isStandalonePageNumber('第 12 页'), true);
  assert.equal(isStandalonePageNumber('xiv'), true);
});

test('pdfLayout：跨页段落接续（无句末标点 + 下页无缩进）与下页缩进不接续', () => {
  const page1: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [lineItem('This sentence begins on page one and', 60, 120, 460, 12)],
  };
  const page2: PdfPageData = {
    pageNumber: 2,
    width: 600,
    height: 800,
    items: [
      lineItem('finishes cleanly on page two.', 60, 700, 200, 12),
      lineItem('Second para on page two continues', 60, 684, 460, 12),
    ],
  };
  const page3: PdfPageData = {
    pageNumber: 3,
    width: 600,
    height: 800,
    items: [
      lineItem('Indented new paragraph on page three.', 90, 700, 300, 12),
      lineItem('Normal baseline line on page three.', 60, 684, 300, 12),
    ],
  };

  const res = analyzePdfPages([page1, page2, page3]);
  assert.equal(res.paragraphs[0], 'This sentence begins on page one and finishes cleanly on page two.');
  // page3 首行有缩进，不应与 page2 末段强行拼接
  assert.ok(res.paragraphs.some((p) => p.startsWith('Indented new paragraph')));
});

test('pdfLayout：疑似双栏检测与超长段切分配置覆盖', () => {
  const twoColPage: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [
      lineItem('Left column line 1', 40, 700, 220, 12),
      lineItem('Right column line 1', 320, 700, 220, 12),
      lineItem('Left column line 2', 40, 684, 220, 12),
      lineItem('Right column line 2', 320, 684, 220, 12),
      lineItem('Left column line 3', 40, 668, 220, 12),
      lineItem('Right column line 3', 320, 668, 220, 12),
      lineItem('Left column line 4', 40, 652, 220, 12),
      lineItem('Right column line 4', 320, 652, 220, 12),
      lineItem('Left column line 5', 40, 636, 220, 12),
      lineItem('Right column line 5', 320, 636, 220, 12),
      lineItem('Left column line 6', 40, 620, 220, 12),
      lineItem('Right column line 6', 320, 620, 220, 12),
    ],
  };

  const res = analyzePdfPages([twoColPage]);
  assert.equal(res.suspectedTwoColumn, true);

  // 配置对象参数覆盖生效（maxParagraphLength）
  const longPage: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [lineItem('Sentence one. '.repeat(30), 60, 700, 460, 12)],
  };
  const customRes = analyzePdfPages([longPage], {
    ...DEFAULT_PDF_LAYOUT_CONFIG,
    maxParagraphLength: 150,
  });
  assert.ok(customRes.paragraphs.length >= 2);
  for (const p of customRes.paragraphs) {
    assert.ok(p.length <= 150);
  }
});

/* ------------------------------------------------------------------ */
/* 第一层 & 端到端：代码生成极简 PDF 样本测试                           */
/* ------------------------------------------------------------------ */

test('PDF 端到端：代码生成极简文字版 PDF 可正常解析，扫描版与损坏文件正确报错', async () => {
  const validBytes = buildMinimalPdf([
    'Hello PDF world. This is a minimal generated text PDF document for automated testing.',
  ]);
  const progressLog: string[] = [];
  const parsed = await parseBookFile(
    new File([validBytes], 'minimal-text.pdf', { type: 'application/pdf' }),
    (msg) => progressLog.push(msg),
  );

  assert.equal(parsed.book.format, 'pdf');
  assert.equal(parsed.book.title, 'minimal-text');
  assert.equal(parsed.chapters.length, 1);
  assert.ok(parsed.chapters[0].paragraphs[0].text.includes('Hello PDF world.'));
  assert.ok(progressLog.some((m) => m.includes('1/1')));

  // 扫描版（无文字层）
  const scannedBytes = buildMinimalPdf(['', '']);
  await assert.rejects(
    () => parseBookFile(new File([scannedBytes], 'scanned.pdf')),
    /未提取到可读正文，可能是扫描件或文字编码不受支持/,
  );

  // 仅含独立页码标记（1 / - 2 - / Page 3 / 4/10）的扫描件也应判定为无可读正文
  const onlyPageNumBytes = buildMinimalPdf(['1', '- 2 -', 'Page 3', '4/10']);
  await assert.rejects(
    () => parseBookFile(new File([onlyPageNumBytes], 'only-pagenums.pdf')),
    /未提取到可读正文，可能是扫描件或文字编码不受支持/,
  );

  // 损坏 PDF
  const corruptBytes = new TextEncoder().encode('%PDF-1.4\nthis is corrupted garbage');
  await assert.rejects(
    () => parseBookFile(new File([corruptBytes], 'broken.pdf')),
    /PDF 文件损坏或无法解析/,
  );
});

test('PDF 回归：合法短文本与仅非抽样页含正文的多页 PDF 不再误判为扫描版', async () => {
  // 1. 单页短文本（仅 12 字符，远低于旧阈值 20）
  const shortBytes = buildMinimalPdf(['Hello world.']);
  const shortParsed = await parseBookFile(
    new File([shortBytes], 'short.pdf', { type: 'application/pdf' }),
  );
  assert.equal(shortParsed.book.format, 'pdf');
  assert.equal(shortParsed.chapters[0].paragraphs[0].text, 'Hello world.');

  // 2. 10 页 PDF：抽样页为 1/3/5/7/9，仅非抽样页第 2 页有正文，其余页空白或仅含页码
  const tenPages = ['1', 'Sparse content on page two.', '- 3 -', '', 'Page 5', '', '7/10', '', '', ''];
  const sparseBytes = buildMinimalPdf(tenPages);
  const sparseParsed = await parseBookFile(
    new File([sparseBytes], 'sparse-10p.pdf', { type: 'application/pdf' }),
  );
  assert.equal(sparseParsed.book.format, 'pdf');
  assert.ok(
    sparseParsed.chapters.some((c) =>
      c.paragraphs.some((p) => p.text.includes('Sparse content on page two.')),
    ),
  );
});

test('PDF 回归：无效 .pdf / .PDF 或 application/pdf 严禁回退 TXT，前 1024 字节偏移仍可识别', async () => {
  const plainText = new TextEncoder().encode('This is actually plain text, not a PDF.');

  // .pdf 扩展名无 %PDF-
  await assert.rejects(
    () => parseBookFile(new File([plainText], 'fake.pdf')),
    /无效或损坏的 PDF 文件/,
  );

  // 大写 .PDF 扩展名无 %PDF-
  await assert.rejects(
    () => parseBookFile(new File([plainText], 'FAKE.PDF')),
    /无效或损坏的 PDF 文件/,
  );

  // MIME 为 application/pdf（即便扩展名不是 .pdf）无 %PDF-
  await assert.rejects(
    () => parseBookFile(new File([plainText], 'fake.txt', { type: 'application/pdf' })),
    /无效或损坏的 PDF 文件/,
  );

  // 前 1024 字节内非 0 偏移含 %PDF- 的合法 PDF 正常解析
  const validPdf = buildMinimalPdf(['Offset PDF content here.']);
  const prefixed = new Uint8Array(64 + validPdf.length);
  prefixed.fill(0x20, 0, 64);
  prefixed.set(validPdf, 64);
  const offsetParsed = await parseBookFile(new File([prefixed], 'offset.pdf'));
  assert.equal(offsetParsed.book.format, 'pdf');
  assert.ok(offsetParsed.chapters[0].paragraphs[0].text.includes('Offset PDF content here.'));
});
