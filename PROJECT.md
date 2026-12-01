# 项目说明：双语学习阅读器（PWA）

> 给 AI 助手的说明：每次开始工作前先读完本文件。严格遵守「技术决定」和「协作规则」，不要自行更换技术路线。

## 1. 项目目标

做一个自用的电子书阅读器，电脑和手机都能用，核心卖点：

1. 支持多种格式导入（EPUB、TXT、HTML、DOCX；后续 MOBI、PDF）
2. EPUB 跨章节**连续滚动**阅读，章节之间没有任何分页、跳转或卡顿感
3. 字体、字号、行距、页面宽度、背景色/文字色可调，舒适阅读
4. 接入用户自己的 **DeepSeek API Key**，做**段落级双语对照翻译**
5. 按用户英语水平做**生词注释**（语境释义），可加入生词本用于学习

## 2. 技术决定（不要改动）

- 形态：**PWA**，一套代码同时支持电脑和手机，可离线、可添加到主屏幕
- 技术栈：React + TypeScript + Vite
- 依赖：`jszip`（解压 EPUB）、`dompurify`（清洗 HTML）、`dexie`（IndexedDB）、`zustand`（状态）、`vite-plugin-pwa`
- 后续按需：`mammoth`（DOCX）、`foliate-js`（MOBI/AZW3）、`pdfjs-dist`（PDF）
- **EPUB 必须自己渲染，不使用 epub.js 的默认阅读视图。**
  原因：epub.js 每章一个 iframe，会造成章节割裂，也难以在段落间插入译文和注释。
  做法：解析 spine → 清洗章节 HTML → 直接渲染到同一个滚动容器，段落都是真实 DOM 节点。
- 所有设置、书籍、进度、翻译缓存、生词本都存在本地 IndexedDB。**API Key 只存本地，禁止写死在代码里或上传。**

## 3. 统一数据结构

所有格式都先转换成下面的结构，阅读器只认这个结构：

```ts
export interface Book {
  id: string;            // 文件内容哈希
  title: string;
  author?: string;
  format: 'epub' | 'txt' | 'html' | 'docx';
  chapters: ChapterMeta[];   // 目录，不含正文
  addedAt: number;
}

export interface ChapterMeta {
  id: string;
  index: number;
  title: string;
}

export interface Chapter extends ChapterMeta {
  bookId: string;
  paragraphs: Paragraph[];   // 正文按需加载，不要一次读入整本书
}

export interface Paragraph {
  id: string;            // `${chapterId}:${序号}`
  html: string;          // 已清洗的 HTML
  text: string;          // 纯文本，用于翻译和分词
  hash: string;          // text 的哈希，用作翻译缓存键
}

export interface Progress {
  bookId: string;
  chapterIndex: number;
  paragraphIndex: number;
  updatedAt: number;
}
```

IndexedDB 表：`books`、`chapters`（按需读）、`progress`、`translations`（键：段落 hash + 目标语言 + 模型）、`vocab`、`settings`。

## 4. 目录结构

```
src/
  core/
    types.ts
    db.ts                 # Dexie 定义
    parsers/
      index.ts            # 按扩展名分发
      epub.ts
      txt.ts
      html.ts
      docx.ts
  reader/
    ContinuousReader.tsx  # 连续滚动 + 章节按需加载
    SettingsPanel.tsx     # 字体/背景/字号等
    useReaderSettings.ts  # 设置，CSS 变量驱动
  library/
    Bookshelf.tsx
    ImportButton.tsx
  translate/              # 第二阶段
    deepseek.ts
    useTranslation.ts
  vocab/                  # 第三阶段
    wordlist.ts
    annotate.ts
    VocabBook.tsx
  App.tsx
```

## 5. 分阶段路线与验收标准

每阶段结束都必须是一个能正常使用的版本。

### 第一阶段：能读

- 项目搭建（Vite + React + TS + PWA）
- EPUB、TXT 导入，生成 Book 与章节
- **连续滚动阅读**：只渲染当前章节及前后各 1 到 2 章；接近边界时自动追加下一章（并卸载很远的章节），滚动无跳变、无闪烁，向上加载章节时不能让当前位置跳动
- 书架页：列出已导入的书，点击打开
- 阅读进度：保存并恢复到「章节 + 段落」位置
- 设置面板：字体（系统字体、衬线、无衬线、可上传字体）、字号、行距、段距、页面宽度、背景/文字色预设（白、米黄、豆沙绿、夜间、纯黑）+ 自定义取色；设置即时生效并保存

**验收**：导入一本 EPUB，能一路连续滚动读完整本；改字体背景即时生效；刷新页面后回到原来的位置。

### 第二阶段：双语翻译

- 设置页填写 DeepSeek API Key（本地保存），提供「测试连接」按钮
- 段落级翻译，译文显示在原文下方；显示模式：仅原文 / 上下对照 / 仅译文
- 用 IntersectionObserver：优先翻译可见段落，并预取后面几屏
- 相邻段落**批量**请求（让模型返回 JSON 数组），并发上限 2 到 3，失败自动退避重试
- 按段落 hash 缓存译文，同一段不重复请求
- 翻译中显示占位状态，失败显示重试按钮，不影响阅读

DeepSeek 接口为 OpenAI 兼容格式：`POST https://api.deepseek.com/chat/completions`，`Authorization: Bearer <key>`。
**先验证浏览器直连是否有 CORS 问题**；若有，用一个极小的转发服务（如 Cloudflare Worker）代理，前端地址做成可配置项。

### 第三阶段：生词注释

- 设置英语水平（如四级、六级、雅思）以及「已掌握词」列表
- 本地词表（如 ECDICT，含词频与考试标签）+ 词形还原，**在本地筛出超出水平的词**，不让 AI 判断哪些是生词
- 只把筛出的词和所在句子发给 DeepSeek，返回**符合当前语境**的简短释义（JSON），缓存结果
- 原文单词上方/下方显示小字注释；电脑悬停显示详情，手机轻点弹出底部卡片
- 一键加入生词本，可标记「已掌握」（之后不再标注）
- 生词本页面：列表、搜索、导出；后续可加间隔重复复习

### 第四阶段：完善

DOCX、MOBI、PDF 导入；书签与笔记；全文搜索；复习功能；离线完善；导出/导入备份（JSON）。

## 6. 电脑 / 手机适配

- 布局响应式：电脑居中阅读列（行宽约 650 到 750px），手机全宽；双语对照手机端只用上下排列
- 设置：电脑为右侧抽屉，手机为底部弹出面板（点屏幕中间呼出）
- 查词：电脑悬停，手机轻点
- 目录：电脑左侧栏，手机全屏页
- 阅读方式统一为连续滚动，不做翻页
- 解析与加载要**流式、按需**，避免手机内存吃紧
- 申请持久化存储 `navigator.storage.persist()`，并提供备份导出，防止 iOS 清理本地数据

## 7. 协作规则（给 AI 助手）

1. 每次只做当前任务，不要顺手改动无关文件或擅自重构
2. **先说实现思路，等确认后再写代码**
3. 不引入本文件未列出的依赖；确实需要时先说明理由
4. 代码用 TypeScript，开启严格模式；不使用 `any`（确有必要时写注释说明）
5. 所有外部输入的 HTML 必须经 DOMPurify 清洗后再渲染
6. 每个任务结束时说明：改了哪些文件、如何手动验证、还有什么已知问题
7. 报错排查时先问清楚复现步骤和完整错误信息，不要凭猜测大改

## 8. 当前进度

- [ ] 第一阶段
- [ ] 第二阶段
- [ ] 第三阶段
- [ ] 第四阶段

（每完成一项请在此打勾，并更新「当前任务」。）

**当前任务**：搭建项目；实现 `core/types.ts`、`core/db.ts`、`parsers/epub.ts`。
