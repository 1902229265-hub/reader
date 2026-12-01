import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { db } from '../core/db';
import { getChapter } from '../core/library';
import type { Book, Chapter } from '../core/types';
import SettingsPanel from './SettingsPanel';
import { FONT_STACKS, THEMES, useReaderSettings } from './useReaderSettings';
import './reader.css';

interface Props {
  book: Book;
  onClose: () => void;
}

/* 单章渲染。memo：追加/前插别的章节时，已有章节不会重新渲染 */
const ChapterView = memo(function ChapterView({ chapter }: { chapter: Chapter }) {
  return (
    <section className="chapter" data-chapter={chapter.index}>
      {chapter.paragraphs.map((p, i) => (
        <div
          key={p.id}
          className="para"
          data-pi={i}
          data-pid={`${chapter.index}:${i}`}
          // p.html 在导入时已经过 DOMPurify 清洗
          dangerouslySetInnerHTML={{ __html: p.html }}
        />
      ))}
    </section>
  );
});

/** 找出当前滚动容器顶部正在阅读的段落 */
function findCurrentParagraph(
  container: HTMLElement,
): { chapterIndex: number; paragraphIndex: number } | null {
  const top = container.getBoundingClientRect().top;
  for (const section of Array.from(container.querySelectorAll<HTMLElement>('section.chapter'))) {
    if (section.getBoundingClientRect().bottom <= top) continue;
    for (const p of Array.from(section.children) as HTMLElement[]) {
      if (p.getBoundingClientRect().bottom > top + 8) {
        return {
          chapterIndex: Number(section.dataset.chapter),
          paragraphIndex: Number(p.dataset.pi),
        };
      }
    }
  }
  return null;
}

export default function ContinuousReader({ book, onClose }: Props) {
  const settings = useReaderSettings();
  const total = book.chapters.length;

  const scrollRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const [chapters, setChapters] = useState<Chapter[]>([]);
  const chaptersRef = useRef<Chapter[]>([]); // 与 state 同步的副本，供异步回调读取最新值
  const [ready, setReady] = useState(false); // 初始位置恢复完成后才允许自动加载/保存进度
  const [panel, setPanel] = useState<'none' | 'settings' | 'toc'>('none');

  const genRef = useRef(0); // 每次「重新打开」自增，丢弃过期的异步结果
  const loadingRef = useRef(false);
  const pendingRestoreRef = useRef<{ chapter: number; paragraph: number } | null>(null);
  const prependHeightRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | undefined>(undefined);

  const commit = useCallback((list: Chapter[]) => {
    chaptersRef.current = list;
    setChapters(list);
  }, []);

  /* ---------- 从指定位置打开（初次打开、目录跳转都走这里） ---------- */
  const openAt = useCallback(
    async (chapterIndex: number, paragraphIndex: number) => {
      const gen = ++genRef.current;
      setReady(false);
      const idx = Math.min(Math.max(chapterIndex, 0), total - 1);
      const first = await getChapter(book.id, idx);
      if (!first || gen !== genRef.current) return;
      const second = idx + 1 < total ? await getChapter(book.id, idx + 1) : undefined;
      if (gen !== genRef.current) return;
      pendingRestoreRef.current = { chapter: idx, paragraph: paragraphIndex };
      commit(second ? [first, second] : [first]);
    },
    [book.id, total, commit],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const progress = await db.progress.get(book.id);
      if (cancelled) return;
      await openAt(progress?.chapterIndex ?? 0, progress?.paragraphIndex ?? 0);
    })();
    return () => {
      cancelled = true;
      genRef.current++;
      window.clearTimeout(saveTimerRef.current);
    };
  }, [book.id, openAt]);

  /* ---------- 向下追加 / 向上前插 ---------- */
  const loadNext = useCallback(async () => {
    if (loadingRef.current) return;
    const last = chaptersRef.current[chaptersRef.current.length - 1];
    if (!last || last.index + 1 >= total) return;
    const gen = genRef.current;
    loadingRef.current = true;
    try {
      const ch = await getChapter(book.id, last.index + 1);
      if (!ch || gen !== genRef.current) return;
      commit([...chaptersRef.current, ch]);
    } finally {
      loadingRef.current = false;
    }
  }, [book.id, total, commit]);

  const loadPrev = useCallback(async () => {
    if (loadingRef.current) return;
    const first = chaptersRef.current[0];
    if (!first || first.index <= 0) return;
    const gen = genRef.current;
    loadingRef.current = true;
    try {
      const ch = await getChapter(book.id, first.index - 1);
      if (!ch || gen !== genRef.current) return;
      // 记下前插之前的内容高度，渲染后据此补偿 scrollTop，保证眼前内容不跳动
      prependHeightRef.current = scrollRef.current?.scrollHeight ?? null;
      commit([ch, ...chaptersRef.current]);
    } finally {
      loadingRef.current = false;
    }
  }, [book.id, commit]);

  /* ---------- 渲染完成后：恢复位置 / 补偿前插造成的高度变化 ---------- */
  useLayoutEffect(() => {
    const c = scrollRef.current;
    if (!c) return;

    const pending = pendingRestoreRef.current;
    if (pending && chaptersRef.current.length > 0) {
      pendingRestoreRef.current = null;
      const el = c.querySelector<HTMLElement>(`[data-pid="${pending.chapter}:${pending.paragraph}"]`);
      c.scrollTop = el
        ? el.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop
        : 0;
      setReady(true);
      return;
    }

    if (prependHeightRef.current !== null) {
      c.scrollTop += c.scrollHeight - prependHeightRef.current;
      prependHeightRef.current = null;
    }
  }, [chapters]);

  /* ---------- 上下哨兵：接近边缘就加载相邻章节 ---------- */
  useEffect(() => {
    if (!ready) return;
    const root = scrollRef.current;
    const top = topRef.current;
    const bottom = bottomRef.current;
    if (!root || !top || !bottom) return;

    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          if (e.target === top) void loadPrev();
          else void loadNext();
        }
      },
      { root, rootMargin: '1500px 0px 1500px 0px' },
    );
    io.observe(top);
    io.observe(bottom);
    // chapters 变化时会重新创建观察者，从而再检查一次哨兵是否仍在范围内
    return () => io.disconnect();
  }, [ready, chapters, loadPrev, loadNext]);

  /* ---------- 阅读进度 ---------- */
  const saveProgress = useCallback(() => {
    const c = scrollRef.current;
    if (!c) return;
    const pos = findCurrentParagraph(c);
    if (!pos) return;
    void db.progress.put({
      bookId: book.id,
      chapterIndex: pos.chapterIndex,
      paragraphIndex: pos.paragraphIndex,
      updatedAt: Date.now(),
    });
  }, [book.id]);

  const onScroll = () => {
    if (!ready) return;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(saveProgress, 400);
  };

  const handleClose = () => {
    if (ready) saveProgress();
    onClose();
  };

  /* ---------- 样式变量 ---------- */
  const theme = THEMES[settings.theme];
  const cssVars = {
    '--bg': theme.bg,
    '--fg': theme.fg,
    '--font': FONT_STACKS[settings.font],
    '--size': `${settings.fontSize}px`,
    '--lh': String(settings.lineHeight),
    '--gap': String(settings.paragraphGap),
    '--width': `${settings.pageWidth}px`,
  } as CSSProperties;

  const lastLoaded = chapters[chapters.length - 1];
  const atEnd = !!lastLoaded && lastLoaded.index === total - 1;

  return (
    <div className="reader-root" style={cssVars}>
      <header className="reader-bar">
        <button type="button" onClick={handleClose}>
          ← 书架
        </button>
        <div className="title">{book.title}</div>
        <button type="button" onClick={() => setPanel(panel === 'toc' ? 'none' : 'toc')}>
          目录
        </button>
        <button type="button" onClick={() => setPanel(panel === 'settings' ? 'none' : 'settings')}>
          Aa
        </button>
      </header>

      <div className="reader-scroll" ref={scrollRef} onScroll={onScroll}>
        <div ref={topRef} className="sentinel" />
        <article className="reader-content">
          {!ready && chapters.length === 0 && <p className="loading">加载中…</p>}
          {chapters.map((ch) => (
            <ChapterView key={ch.id} chapter={ch} />
          ))}
          {atEnd && <p className="the-end">— 全书完 —</p>}
        </article>
        <div ref={bottomRef} className="sentinel" />
      </div>

      {panel !== 'none' && <div className="backdrop" onClick={() => setPanel('none')} />}
      {panel === 'settings' && <SettingsPanel />}
      {panel === 'toc' && (
        <div className="panel toc">
          {book.chapters.map((c) => (
            <button
              key={c.id}
              type="button"
              className="toc-item"
              onClick={() => {
                setPanel('none');
                void openAt(c.index, 0);
              }}
            >
              {c.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
