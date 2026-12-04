import assert from 'node:assert/strict';
import test from 'node:test';
import { cyrb53 } from '../src/core/parsers/common';
import { PdfChapterAssembler } from '../src/core/parsers/pdfChapterAssembler';
import {
  PdfImportError,
  type PdfChapterAssemblyEvent,
} from '../src/core/parsers/pdfImportTypes';
import {
  extractHeaderFooterTemplates,
  selectHeaderFooterSamplePages,
  type PdfPageData,
  type PdfTextItem,
} from '../src/core/parsers/pdfLayout';

function item(str: string, x: number, y: number, width = str.length * 6, height = 12): PdfTextItem {
  return { str, x, y, width, height };
}

test('跨批中英文与连字符断段衔接：不同批次切分产生完全一致的段落与哈希', () => {
  const pages: PdfPageData[] = [
    {
      pageNumber: 1,
      width: 600,
      height: 800,
      items: [item('This is an extraor-', 60, 140, 460, 12)],
    },
    {
      pageNumber: 2,
      width: 600,
      height: 800,
      items: [
        item('dinary cross-batch continuation.', 60, 700, 220, 12),
        item('这是一段跨批次衔接的中文正文，在第一页末尾没有标点', 60, 140, 460, 12),
      ],
    },
    {
      pageNumber: 3,
      width: 600,
      height: 800,
      items: [item('并在下一页无缝接续完成。', 60, 700, 220, 12)],
    },
  ];

  // 单批喂入
  const single = new PdfChapterAssembler({
    bookId: 'book-1',
    bookTitle: 'Test',
    totalPages: 3,
  });
  single.pushBatch(pages);
  const resSingle = single.finalize();

  // 每批 1 页跨批喂入
  const chunked = new PdfChapterAssembler({
    bookId: 'book-1',
    bookTitle: 'Test',
    totalPages: 3,
  });
  chunked.pushBatch([pages[0]]);
  chunked.pushBatch([pages[1]]);
  chunked.pushBatch([pages[2]]);
  const resChunked = chunked.finalize();

  assert.equal(resChunked.chapters.length, 1);
  assert.equal(resChunked.chapters[0].paragraphs.length, 2);
  assert.equal(
    resChunked.chapters[0].paragraphs[0].text,
    'This is an extraordinary cross-batch continuation.',
  );
  assert.equal(
    resChunked.chapters[0].paragraphs[1].text,
    '这是一段跨批次衔接的中文正文，在第一页末尾没有标点并在下一页无缝接续完成。',
  );
  assert.equal(
    resChunked.chapters[0].paragraphs[0].hash,
    cyrb53('This is an extraordinary cross-batch continuation.'),
  );
  assert.deepEqual(resChunked.chapters, resSingle.chapters);
});

test('标题恰好落在批次边界：延迟选定 heading 策略且不强行断章', () => {
  const pages: PdfPageData[] = [
    {
      pageNumber: 1,
      width: 600,
      height: 800,
      items: [
        item('Chapter 1 Opening', 60, 700, 180, 14),
        item('Opening paragraph on page one.', 60, 660, 300, 12),
      ],
    },
    {
      pageNumber: 2,
      width: 600,
      height: 800,
      items: [
        item('Continued paragraph in chapter one.', 60, 700, 300, 12),
        // 标题落在 Batch 1 的最后一页末尾
        item('Chapter 2 Turning Point', 60, 200, 200, 14),
      ],
    },
    {
      pageNumber: 3,
      width: 600,
      height: 800,
      items: [item('First body paragraph of chapter two.', 60, 700, 300, 12)],
    },
  ];

  const assembler = new PdfChapterAssembler({
    bookId: 'book-2',
    bookTitle: 'Boundary Book',
    totalPages: 3,
  });
  assembler.pushBatch(pages.slice(0, 2)); // Batch 1 末尾包含 Chapter 2 标题
  assembler.pushBatch(pages.slice(2)); // Batch 2 包含 Chapter 2 正文
  const res = assembler.finalize();

  assert.equal(res.strategy, 'heading');
  assert.equal(res.chapters.length, 2);
  assert.equal(res.chapters[0].title, 'Chapter 1 Opening');
  assert.equal(res.chapters[0].paragraphs.length, 2);
  assert.equal(res.chapters[1].title, 'Chapter 2 Turning Point');
  assert.equal(res.chapters[1].paragraphs.length, 1);
  assert.equal(res.chapters[1].paragraphs[0].text, 'First body paragraph of chapter two.');
});

test('跨空白页不误拼：中间隔空白页时前后段落保持独立', () => {
  const pages: PdfPageData[] = [
    {
      pageNumber: 1,
      width: 600,
      height: 800,
      items: [item('Paragraph on page one without terminal punct', 60, 200, 400, 12)],
    },
    {
      pageNumber: 2,
      width: 600,
      height: 800,
      items: [], // 空白页
    },
    {
      pageNumber: 3,
      width: 600,
      height: 800,
      items: [item('separate text after blank page.', 60, 700, 300, 12)],
    },
  ];

  const assembler = new PdfChapterAssembler({
    bookId: 'book-3',
    bookTitle: 'Blank Page Test',
    totalPages: 3,
  });
  assembler.pushBatch([pages[0]]);
  assembler.pushBatch([pages[1]]);
  assembler.pushBatch([pages[2]]);
  const res = assembler.finalize();

  assert.equal(res.chapters[0].paragraphs.length, 2);
  assert.equal(
    res.chapters[0].paragraphs[0].text,
    'Paragraph on page one without terminal punct',
  );
  assert.equal(res.chapters[0].paragraphs[1].text, 'separate text after blank page.');
});

test('全文轻采样页眉模板：含首尾上限 24 页、首中尾模板变化不误删后半本正文且标题不被当页眉删除', () => {
  // 抽样页码含首尾且不超过 24 页
  const sampleNums = selectHeaderFooterSamplePages(120, 24);
  assert.equal(sampleNums.length, 24);
  assert.equal(sampleNums[0], 1);
  assert.equal(sampleNums[sampleNums.length - 1], 120);

  // 构造 12 页文档：
  // - 前 6 页顶部 10% 有小字号页眉 "Book Header 1..6"（9pt）
  // - 第 7 页顶部 10% 有章节标题 "Chapter 2 Second Half"（14pt，绝不能被当页眉删）
  // - 后 6 页顶部 10% 有大字号正文（13pt）且文字与前半本页眉同名时，因字号不符也不误删
  const pages: PdfPageData[] = Array.from({ length: 12 }, (_, idx) => {
    const p = idx + 1;
    if (p <= 6) {
      return {
        pageNumber: p,
        width: 600,
        height: 800,
        items: [
          item(`Book Header ${p}`, 200, 760, 120, 9),
          item(`First half body on page ${p}.`, 60, 500, 300, 12),
        ],
      };
    }
    return {
      pageNumber: p,
      width: 600,
      height: 800,
      items: [
        ...(p === 7
          ? [item('Chapter 2 Second Half', 60, 755, 220, 14)]
          : [item(`Book Header ${p}`, 60, 755, 200, 13)]), // 字号 13pt != 9pt，不误删
        item(`Second half body on page ${p}.`, 60, 500, 300, 12),
      ],
    };
  });

  const templates = extractHeaderFooterTemplates(pages, 12);
  const assembler = new PdfChapterAssembler({
    bookId: 'book-4',
    bookTitle: 'Header Shift',
    totalPages: 12,
    templates,
  });
  assembler.pushBatch(pages);
  const res = assembler.finalize();

  const allText = res.chapters.flatMap((c) => c.paragraphs.map((p) => p.text));
  // 前半本 9pt 页眉已被过滤
  assert.ok(!allText.includes('Book Header 1'));
  // 第 7 页顶部区域的章节标题完整保留
  assert.ok(
    allText.includes('Chapter 2 Second Half') ||
      res.chapters.some((c) => c.title === 'Chapter 2 Second Half'),
  );
  // 后半本正文全部保留（未因页眉模板变化被误删）
  assert.ok(allText.some((t) => t.includes('Second half body on page 12.')));
  assert.ok(allText.some((t) => t.includes('Book Header 8')));
});

test('稀疏标题超长文档：触发确定性子切分而非误拒整本书', () => {
  const events: PdfChapterAssemblyEvent[] = [];
  const pages: PdfPageData[] = Array.from({ length: 24 }, (_, idx) => {
    const p = idx + 1;
    const items: PdfTextItem[] = [];
    if (p === 1) items.push(item('第一章 漫长开篇', 60, 720, 160, 14));
    if (p === 22) items.push(item('第二章 简短尾声', 60, 720, 160, 14));
    items.push(item(`第 ${p} 页正文内容，完整可读。`, 60, 500, 300, 12));
    return { pageNumber: p, width: 600, height: 800, items };
  });

  const assembler = new PdfChapterAssembler({
    bookId: 'book-5',
    bookTitle: 'Sparse Headings Novel',
    totalPages: 24,
    budget: {
      maxPagesPerChapter: 8,
      defaultSubSplitPages: 5,
    },
    onEvent: (e) => events.push(e),
  });

  // 按 6 页一批喂入
  for (let i = 0; i < pages.length; i += 6) {
    assembler.pushBatch(pages.slice(i, i + 6));
  }
  const res = assembler.finalize();

  assert.equal(res.strategy, 'heading');
  assert.ok(events.some((e) => e.type === 'subsplit_applied'));
  // 第一章跨 21 页（> 8），按每 5 页确定性切分为子章，而不是抛错拒绝
  assert.ok(res.chapters.some((c) => c.title === '第一章 漫长开篇（第 1 部分）'));
  assert.ok(res.chapters.some((c) => c.title === '第一章 漫长开篇（第 2 部分）'));
  assert.ok(res.chapters.some((c) => c.title === '第二章 简短尾声'));
});

test('预算超限报错：单页复杂度超限与累计字符预算超限抛出显式 PdfImportError', () => {
  // 1. 单页文本项数超限 → PAGE_TOO_COMPLEX
  const complexPage: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: Array.from({ length: 12 }, (_, i) => item('x', 60 + i * 10, 700, 8, 12)),
  };
  const a1 = new PdfChapterAssembler({
    bookId: 'book-6',
    bookTitle: 'Complex',
    totalPages: 1,
    budget: { maxItemsPerPage: 10 },
  });
  assert.throws(
    () => a1.pushPage(complexPage),
    (err: unknown) => err instanceof PdfImportError && err.code === 'PAGE_TOO_COMPLEX',
  );

  // 2. 累计字符预算超限 → CHAR_BUDGET_EXCEEDED
  const p1: PdfPageData = {
    pageNumber: 1,
    width: 600,
    height: 800,
    items: [item('A'.repeat(60), 60, 700, 400, 12)],
  };
  const p2: PdfPageData = {
    pageNumber: 2,
    width: 600,
    height: 800,
    items: [item('B'.repeat(60), 60, 700, 400, 12)],
  };
  const a2 = new PdfChapterAssembler({
    bookId: 'book-7',
    bookTitle: 'Huge',
    totalPages: 2,
    budget: { maxTotalChars: 100 },
  });
  a2.pushPage(p1);
  assert.throws(
    () => a2.pushPage(p2),
    (err: unknown) => err instanceof PdfImportError && err.code === 'CHAR_BUDGET_EXCEEDED',
  );
});
