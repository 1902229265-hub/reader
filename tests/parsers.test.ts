import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { Window } from 'happy-dom';

// 在导入依赖 DOMPurify / DOMParser 的解析模块前挂载 happy-dom Window
const happyWindow = new Window();

// happy-dom v21 中 Node.prototype.nodeName getter 对 Element 返回空串，导致 DOMPurify 3.5 误判标签名为空；按 W3C 规范补齐
const origNodeNameDesc = Object.getOwnPropertyDescriptor(happyWindow.Node.prototype, 'nodeName');
if (origNodeNameDesc?.get) {
  const origGet = origNodeNameDesc.get;
  Object.defineProperty(happyWindow.Node.prototype, 'nodeName', {
    configurable: true,
    get() {
      if (this.nodeType === 1 && typeof this.tagName === 'string') return this.tagName;
      if (this.nodeType === 3) return '#text';
      if (this.nodeType === 8) return '#comment';
      if (this.nodeType === 9) return '#document';
      if (this.nodeType === 11) return '#document-fragment';
      return origGet.call(this);
    },
  });
}

// happy-dom 的 getElementsByTagNameNS 对通配命名空间 '*' 存在缺失，按 W3C DOM 规范补齐
const xmlSample = new happyWindow.DOMParser().parseFromString('<r/>', 'application/xml');
const protos = new Set([
  happyWindow.Document.prototype,
  happyWindow.Element.prototype,
  Object.getPrototypeOf(xmlSample),
]);
for (const proto of protos) {
  if (!proto || typeof proto.getElementsByTagNameNS !== 'function') continue;
  const orig = proto.getElementsByTagNameNS;
  proto.getElementsByTagNameNS = function (ns: string | null, localName: string) {
    if (ns === '*') {
      const all = Array.from(this.getElementsByTagName('*')) as Element[];
      return all.filter((el) => localName === '*' || el.localName === localName);
    }
    return orig.call(this, ns, localName);
  };
}

Object.assign(globalThis, {
  window: happyWindow,
  document: happyWindow.document,
  DOMParser: happyWindow.DOMParser,
  Node: happyWindow.Node,
  Element: happyWindow.Element,
  HTMLElement: happyWindow.HTMLElement,
});

const {
  SUPPORTED_EXTENSIONS,
  detectBookFormat,
  isSupportedBookFile,
  parseBookFile,
} = await import('../src/core/parsers/index');
const { cyrb53 } = await import('../src/core/parsers/common');
const { parseEpub } = await import('../src/core/parsers/epub');
const { extractRtfText } = await import('../src/core/parsers/rtf');
const { checkTextDecoderSupport, decodeTxtBytes } = await import('../src/core/parsers/txt');

function makeFile(data: Uint8Array | string, name: string, type = ''): File {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return new File([bytes], name, { type });
}

/* ------------------------------------------------------------------ */
/* 1. EPUB 抽取公共模块后的回归验证                                     */
/* ------------------------------------------------------------------ */

test('EPUB 解析回归：抽取 common 后元数据、目录、段落、清洗与哈希保持一致', async () => {
  const zip = new JSZip();
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Sample EPUB</dc:title>
    <dc:creator>Test Author</dc:creator>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
  </spine>
</package>`,
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Chapter One</text></navLabel>
      <content src="ch1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`,
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    `<!DOCTYPE html>
<html>
  <body>
    <script>alert('xss')</script>
    <p>Hello <a href="#note1">internal</a> and <a href="https://example.com">external</a>.</p>
  </body>
</html>`,
  );

  const epubBytes = await zip.generateAsync({ type: 'uint8array' });
  const file = makeFile(epubBytes, 'sample.epub', 'application/epub+zip');
  const parsed = await parseEpub(file);

  assert.equal(parsed.book.format, 'epub');
  assert.equal(parsed.book.title, 'Sample EPUB');
  assert.equal(parsed.book.author, 'Test Author');
  assert.equal(parsed.chapters.length, 1);
  assert.equal(parsed.chapters[0].title, 'Chapter One');
  assert.equal(parsed.chapters[0].paragraphs.length, 1);

  const p = parsed.chapters[0].paragraphs[0];
  assert.equal(p.text, 'Hello internal and external.');
  assert.equal(p.hash, cyrb53('Hello internal and external.'));
  assert.ok(!p.html.includes('<script>'));
  assert.ok(!p.html.includes('href="#note1"'));
  assert.ok(p.html.includes('href="https://example.com"'));
  assert.ok(p.html.includes('target="_blank"'));
});

/* ------------------------------------------------------------------ */
/* 2. 格式识别、白名单与大小限制                                        */
/* ------------------------------------------------------------------ */

test('阶段 2 扩展名清单包含 .pdf 且不包含 .mobi，明显非文本扩展名直接拒绝', async () => {
  assert.equal(isSupportedBookFile('a.epub'), true);
  assert.equal(isSupportedBookFile('a.txt'), true);
  assert.equal(isSupportedBookFile('a.fb2'), true);
  assert.equal(isSupportedBookFile('a.fb2.zip'), true);
  assert.equal(isSupportedBookFile('a.rtf'), true);
  assert.equal(isSupportedBookFile('a.pdf'), true);
  assert.equal(isSupportedBookFile('a.mobi'), false);
  assert.ok((SUPPORTED_EXTENSIONS as readonly string[]).includes('.pdf'));
  assert.ok(!(SUPPORTED_EXTENSIONS as readonly string[]).includes('.mobi'));

  // 明显非文本扩展名不回退按 TXT
  for (const badName of ['doc.docx', 'pic.jpg', 'img.png', 'app.exe', 'book.mobi']) {
    const f = makeFile('plain text content', badName);
    await assert.rejects(() => parseBookFile(f), /暂不支持该格式/);
  }

  // 魔数识别 PDF（含前 1024 字节内带前置垃圾字节）/ MOBI
  const pdfBuf = new TextEncoder().encode('%PDF-1.7\n1 0 obj').buffer;
  assert.equal(await detectBookFormat(pdfBuf, 'fake.txt'), 'pdf');
  const paddedPdf = new Uint8Array(64);
  paddedPdf.set(new TextEncoder().encode('%PDF-1.4\n'), 32);
  assert.equal(await detectBookFormat(paddedPdf.buffer, 'fake.txt'), 'pdf');

  const mobiBytes = new Uint8Array(80);
  mobiBytes.set(new TextEncoder().encode('BOOKMOBI'), 60);
  assert.equal(await detectBookFormat(mobiBytes.buffer, 'fake.txt'), 'mobi');
  await assert.rejects(() => parseBookFile(makeFile(mobiBytes, 'fake.txt')), /暂不支持该格式/);
});

test('扩展名与内容不符时以内容为准（RTF 伪装 .txt）', async () => {
  const rtf = '{\\rtf1\\ansi Hello RTF World\\par Second paragraph.}';
  const parsed = await parseBookFile(makeFile(rtf, 'disguised.txt'));
  assert.equal(parsed.book.format, 'rtf');
  assert.equal(parsed.chapters[0].paragraphs[0].text, 'Hello RTF World');
  assert.equal(parsed.chapters[0].paragraphs[1].text, 'Second paragraph.');
});

/* ------------------------------------------------------------------ */
/* 3. TXT 解析测试                                                     */
/* ------------------------------------------------------------------ */

test('TXT：UTF-8 中文一行一段、去全角缩进、章节识别与 XSS 转义', async () => {
  const text = [
    '第一章 启程',
    '',
    '\u3000\u3000这是第一段，包含 <script>alert(1)</script> & 特殊符号。',
    '\u3000\u3000这是第二段。',
    '',
    '第二章 抵达',
    '',
    '\u3000\u3000终于到达目的地。',
  ].join('\n');

  const parsed = await parseBookFile(makeFile(text, '中文测试.txt'));
  assert.equal(parsed.book.format, 'txt');
  assert.equal(parsed.book.title, '中文测试');
  assert.equal(parsed.book.author, undefined);
  assert.equal(parsed.importNote, '编码：UTF-8');
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, '第一章 启程');
  assert.equal(parsed.chapters[1].title, '第二章 抵达');
  assert.equal(
    parsed.chapters[0].paragraphs[0].text,
    '这是第一段，包含 <script>alert(1)</script> & 特殊符号。',
  );
  assert.ok(parsed.chapters[0].paragraphs[0].html.includes('&lt;script&gt;'));
  assert.ok(!parsed.chapters[0].paragraphs[0].html.includes('<script>'));
});

test('TXT：GBK (GB18030) 编码自动识别并在 importNote 中返回', async () => {
  // GBK 编码："第一章 序幕\n\n你好世界，这是一个测试文件。\n\n第二章 尾声\n\n再见朋友。"
  const gbkBytes = new Uint8Array([
    0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xd0, 0xf2, 0xc4, 0xbb, 0x0a, 0x0a,
    0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xa3, 0xac, 0xd5, 0xe2, 0xca, 0xc7,
    0xd2, 0xbb, 0xb8, 0xf6, 0xb2, 0xe2, 0xca, 0xd4, 0xce, 0xc4, 0xbc, 0xfe, 0xa1, 0xa3,
    0x0a, 0x0a,
    0xb5, 0xda, 0xb6, 0xfe, 0xd5, 0xc2, 0x20, 0xce, 0xb2, 0xc9, 0xf9, 0x0a, 0x0a,
    0xd4, 0xd9, 0xbc, 0xfb, 0xc5, 0xf3, 0xd3, 0xd1, 0xa1, 0xa3,
  ]);

  const parsed = await parseBookFile(makeFile(gbkBytes, 'gbk-book.txt'));
  assert.equal(parsed.importNote, '编码：GB18030');
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, '第一章 序幕');
  assert.equal(parsed.chapters[0].paragraphs[0].text, '你好世界，这是一个测试文件。');
  assert.equal(parsed.chapters[1].title, '第二章 尾声');
});

test('TXT：带 UTF-8 BOM、UTF-16LE BOM 与无 BOM UTF-16LE 均能正确解码，纯二进制 NUL 被拒绝', () => {
  // UTF-8 BOM
  const utf8Body = new TextEncoder().encode('Hello BOM');
  const utf8Bom = new Uint8Array(3 + utf8Body.length);
  utf8Bom.set([0xef, 0xbb, 0xbf], 0);
  utf8Bom.set(utf8Body, 3);
  assert.deepEqual(decodeTxtBytes(utf8Bom), { text: 'Hello BOM', encoding: 'UTF-8 (BOM)' });

  // UTF-16LE BOM
  const str = 'Hello UTF16';
  const utf16Bom = new Uint8Array(2 + str.length * 2);
  utf16Bom[0] = 0xff;
  utf16Bom[1] = 0xfe;
  for (let i = 0; i < str.length; i++) {
    utf16Bom[2 + i * 2] = str.charCodeAt(i);
    utf16Bom[2 + i * 2 + 1] = 0;
  }
  assert.deepEqual(decodeTxtBytes(utf16Bom), { text: 'Hello UTF16', encoding: 'UTF-16LE' });

  // 无 BOM UTF-16LE（不被误判为二进制）
  const utf16NoBom = utf16Bom.subarray(2);
  assert.deepEqual(decodeTxtBytes(utf16NoBom), { text: 'Hello UTF16', encoding: 'UTF-16LE' });

  // 非 UTF-16 的随机二进制含 NUL 字节应拒绝
  const binary = new Uint8Array([0x89, 0x50, 0x00, 0x00, 0x00, 0x0d, 0x00, 0x00, 0x12, 0x34]);
  assert.throws(() => decodeTxtBytes(binary), /疑似二进制/);

  // 编码支持检测辅助函数可用
  const checks = checkTextDecoderSupport();
  assert.ok(checks.some((c) => c.label === 'gb18030' && c.supported));
});

test('TXT：硬换行英文合并（含行尾连字符去连字符）与无章节 30000 字切分 + 超长段切分', async () => {
  const hardWrapped = [
    'Chapter 1 The Beginning',
    '',
    'It was a bright cold day in April, and the clocks were strik-',
    'ing thirteen. Winston Smith, his chin nuzzled into his breast',
    'in an effort to escape the vile wind, slipped quickly inside.',
    '',
    'The hallway smelt of boiled cabbage and old rag mats. At one',
    'end of it a coloured poster, too large for indoor display,',
    'had been tacked to the wall.',
    '',
    'Chapter 2 The Next Step',
    '',
    'Outside, even through the shut window-pane, the world looked',
    'cold and quiet in the late afternoon light.',
  ].join('\n');

  const parsed = await parseBookFile(makeFile(hardWrapped, 'english.txt'));
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, 'Chapter 1 The Beginning');
  assert.ok(parsed.chapters[0].paragraphs[0].text.includes('striking thirteen.'));
  assert.equal(parsed.chapters[0].paragraphs.length, 2);

  // 无章节标题且超过 30000 字 → 按约 30000 字切分为「第 N 部分」
  const para500 = `${'这是一段用于测试自动分章的中文段落内容。'.repeat(25)}`;
  const longBook = Array.from({ length: 70 }, () => para500).join('\n');
  const parsedLong = await parseBookFile(makeFile(longBook, 'no-headings.txt'));
  assert.ok(parsedLong.chapters.length >= 2);
  assert.equal(parsedLong.chapters[0].title, '第 1 部分');
  assert.equal(parsedLong.chapters[1].title, '第 2 部分');

  // 单段超 2000 字 → 在句子边界切分
  const hugePara = 'This is a normal English sentence for splitting. '.repeat(60);
  const parsedHuge = await parseBookFile(makeFile(hugePara, 'huge-para.txt'));
  assert.ok(parsedHuge.chapters[0].paragraphs.length >= 2);
  for (const p of parsedHuge.chapters[0].paragraphs) {
    assert.ok(p.text.length <= 2000);
  }
});

/* ------------------------------------------------------------------ */
/* 4. FB2 解析测试                                                     */
/* ------------------------------------------------------------------ */

test('FB2：windows-1251 XML 声明解码、嵌套 section、封面、脚注 <sup> 与 notes 章节', async () => {
  // 构造一段真正的 windows-1251 字节：标题 "Привет" (0xCF 0xF0 0xE8 0xE2 0xE5 0xF2)
  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const xmlBeforeTitle = `<?xml version="1.0" encoding="windows-1251"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Leo</first-name><last-name>Tolstoy</last-name></author>
      <book-title>`;
  const xmlAfterTitle = `</book-title>
      <coverpage><image l:href="#cover.png"/></coverpage>
    </title-info>
  </description>
  <body>
    <section>
      <title><p>Part 1</p></title>
      <p>Lead paragraph before child section<a l:href="#n1" type="note">[1]</a>.</p>
      <section>
        <title><p>Scene 1</p></title>
        <p>Nested <emphasis>italic</emphasis> and <strong>bold</strong>.</p>
        <poem><stanza><v>Line one</v><v>Line two</v></stanza></poem>
      </section>
    </section>
  </body>
  <body name="notes">
    <section id="n1">
      <title><p>1</p></title>
      <p>Footnote explanation text.</p>
    </section>
  </body>
  <binary id="cover.png" content-type="image/png">${tinyPngB64}</binary>
</FictionBook>`;

  const encoder = new TextEncoder();
  const part1 = encoder.encode(xmlBeforeTitle);
  const cp1251Title = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет"
  const part2 = encoder.encode(xmlAfterTitle);
  const full = new Uint8Array(part1.length + cp1251Title.length + part2.length);
  full.set(part1, 0);
  full.set(cp1251Title, part1.length);
  full.set(part2, part1.length + cp1251Title.length);

  const parsed = await parseBookFile(makeFile(full, 'russian.fb2'));
  assert.equal(parsed.book.format, 'fb2');
  assert.equal(parsed.book.title, 'Привет');
  assert.equal(parsed.book.author, 'Leo Tolstoy');
  assert.ok(parsed.book.cover?.startsWith('data:image/png;base64,'));

  // 3 章：Part 1 前置正文、Part 1 · Scene 1、注释
  assert.equal(parsed.chapters.length, 3);
  assert.equal(parsed.chapters[0].title, 'Part 1');
  assert.ok(parsed.chapters[0].paragraphs[0].html.includes('<sup>[1]</sup>'));
  assert.ok(!parsed.chapters[0].paragraphs[0].html.includes('<a'));

  assert.equal(parsed.chapters[1].title, 'Part 1 · Scene 1');
  assert.ok(parsed.chapters[1].paragraphs[0].html.includes('<em>italic</em>'));
  assert.ok(parsed.chapters[1].paragraphs[1].html.includes('<blockquote>'));
  assert.ok(parsed.chapters[1].paragraphs[1].html.includes('<br'));

  assert.equal(parsed.chapters[2].title, '注释');
  assert.ok(parsed.chapters[2].paragraphs.some((p) => p.text.includes('Footnote explanation text.')));
});

test('FB2：.fb2.zip 正常解压导入', async () => {
  const fb2Xml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><book-title>Zipped FB2</book-title></title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Hello from fb2.zip</p></section></body>
</FictionBook>`;
  const zip = new JSZip();
  zip.file('book.fb2', fb2Xml);
  const zipBytes = await zip.generateAsync({ type: 'uint8array' });

  const parsed = await parseBookFile(makeFile(zipBytes, 'book.fb2.zip'));
  assert.equal(parsed.book.format, 'fb2');
  assert.equal(parsed.book.title, 'Zipped FB2');
  assert.equal(parsed.chapters[0].paragraphs[0].text, 'Hello from fb2.zip');
});

/* ------------------------------------------------------------------ */
/* 5. RTF 解析测试                                                     */
/* ------------------------------------------------------------------ */

test('RTF：中文 \\\'hh 连续字节解码、\\uN 正负值与 \\ucN 跳过、跳过目的地、畸形截断不死循环', async () => {
  // \ansicpg936 下连续 \'hh 解码为 "你好世界"；\u20013? = "中"；\u25991? = "文"
  // 用 \u-26215? 验证负数有符号 16 位：65536 - 26215 = 39321 (香)
  const rtf = [
    '{\\rtf1\\ansi\\ansicpg936',
    '{\\fonttbl{\\f0 SimSun;}}',
    '{\\colortbl;\\red0\\green0\\blue0;}',
    '{\\*\\generator CustomEditor 1.0;}',
    '{\\pict 01020304abcdef}',
    '\\uc1 \\\'c4\\\'e3\\\'ba\\\'c3\\\'ca\\\'c0\\\'bd\\\'e7\\par ',
    '\\uc2 \\u20013??\\u25991??\\u-26215??\\par ',
    'Escaped: \\\\ \\{ \\} \\emdash \\ldblquote Hi\\rdblquote',
    '}',
  ].join('');

  const parsed = await parseBookFile(makeFile(rtf, 'sample.rtf'));
  assert.equal(parsed.book.format, 'rtf');
  assert.equal(parsed.chapters[0].paragraphs[0].text, '你好世界');
  assert.equal(parsed.chapters[0].paragraphs[1].text, '中文香');
  assert.equal(parsed.chapters[0].paragraphs[2].text, 'Escaped: \\ { } \u2014\u201cHi\u201d');

  // 畸形 RTF（括号不匹配、末尾截断反斜杠、不完整 \'）：不报错不死循环，提取可用正文
  const malformed = '{\\rtf1\\ansi {{{Broken start\\par Valid text here\\\'a\\';
  const extracted = extractRtfText(new TextEncoder().encode(malformed));
  assert.ok(extracted.includes('Broken start'));
  assert.ok(extracted.includes('Valid text here'));
});
