import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { db, getSetting } from '../core/db';
import { getChapter } from '../core/library';
import type { Book, Chapter, Paragraph } from '../core/types';
import { SETTING_DEEPSEEK_API_KEY } from '../translate/deepseek';
import {
  getTranslatorStatus,
  shouldSkipTranslation,
  subscribeTranslatorStatus,
  type TranslatorStatus,
} from '../translate/translator';
import {
  abortParagraphTranslation,
  cancelActiveTranslations,
  hydrateChapterTranslations,
  requestParagraphTranslation,
  resetInMemoryTranslations,
  resetTranslationSession,
  retryParagraphTranslation,
  setActiveTranslationConfig,
  useParagraphTranslation,
} from '../translate/useTranslation';
import {
  abortParagraphAnnotation,
  cancelActiveAnnotations,
  clearAnnotationsForOtherConfigs,
  getParagraphAnnotatedWord,
  refreshMountedAnnotations,
  requestParagraphAnnotation,
  resetAnnotationSession,
  subscribeAnnotationsInvalidated,
  useParagraphAnnotation,
} from '../vocab/useAnnotation';
import WordCard, { closeWordCard, openWordCard, useWordCardOpen } from '../vocab/WordCard';
import SettingsPanel from './SettingsPanel';
import {
  FONT_STACKS,
  resolveAiModel,
  resolveTranslationProvider,
  THEMES,
  useReaderSettings,
} from './useReaderSettings';
import type { TranslationMode } from './useReaderSettings';
import './reader.css';

interface Props {
  book: Book;
  onClose: () => void;
}

interface ReaderTranslationContextValue {
  registerParagraph: (
    el: HTMLElement | null,
    prevEl: HTMLElement | null,
    paragraph: Paragraph,
  ) => void;
  restoreAnchor: () => void;
}

const ReaderTranslationContext = createContext<ReaderTranslationContextValue | null>(null);

const MODE_ORDER: TranslationMode[] = ['off', 'bilingual', 'translation'];
const MODE_SHORT_LABEL: Record<TranslationMode, string> = {
  off: '原文',
  bilingual: '双语',
  translation: '仅译',
};
const VISIBLE_DWELL_MS = 200;

function getHeadingClass(html: string): string {
  const match = html.trimStart().match(/^<(h[1-6])\b/i);
  return match ? ` para-trans-${match[1].toLowerCase()}` : '';
}

/* 单段渲染：只订阅自身 hash 的译文状态，避免整本书重渲染 */
const ParagraphView = memo(function ParagraphView({
  chapterIndex,
  index,
  paragraph,
}: {
  chapterIndex: number;
  index: number;
  paragraph: Paragraph;
}) {
  const ctx = useContext(ReaderTranslationContext);
  const mode = useReaderSettings((s) => s.translationMode);
  const annotateEnabled = useReaderSettings((s) => s.annotateEnabled);
  const vocabLevel = useReaderSettings((s) => s.vocabLevel);
  const vocabFreqThreshold = useReaderSettings((s) => s.vocabFreqThreshold);
  const trans = useParagraphTranslation(paragraph.hash);
  const ann = useParagraphAnnotation(paragraph.hash, vocabLevel, vocabFreqThreshold);

  const elRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      const prev = elRef.current;
      if (prev === node) return;
      elRef.current = node;
      ctx?.registerParagraph(node, prev, paragraph);
    },
    [ctx, paragraph],
  );

  // 首次挂载不触发补偿；仅当该段译文或生词标注变化导致高度变化时按锚点补偿滚动位置
  useLayoutEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    ctx?.restoreAnchor();
  }, [trans, ann, ctx]);

  const skipTrans = shouldSkipTranslation(paragraph);
  const isOnlyTrans = mode === 'translation';
  const hasDone = !skipTrans && trans.status === 'done';
  // 被跳过的表格与代码块在「仅译文」模式下仍原样保留原文，防止技术书代码/对照表消失
  const showOrig = skipTrans || mode === 'off' || mode === 'bilingual' || !hasDone;
  const showTrans =
    !skipTrans && mode !== 'off' && trans.status !== 'skipped' && trans.status !== 'idle';
  const headingClass = hasDone ? getHeadingClass(paragraph.html) : '';
  const origHtml =
    annotateEnabled && !isOnlyTrans && ann.status === 'done' && ann.html
      ? ann.html
      : paragraph.html;

  return (
    <div
      ref={setRef}
      className="para"
      data-pi={index}
      data-pid={`${chapterIndex}:${index}`}
      data-hash={paragraph.hash}
    >
      {showOrig && (
        <div
          className="para-orig"
          // paragraph.html 在导入时已经过 DOMPurify 清洗；ann.html 由可信 DOM API 纯文本构造
          dangerouslySetInnerHTML={{ __html: origHtml }}
        />
      )}
      {showTrans && trans.status === 'done' && (
        <div
          className={`para-trans${isOnlyTrans ? ' para-trans-only' : ''}${
            trans.fresh ? ' para-trans-fresh' : ''
          }${headingClass}`}
        >
          {trans.text}
        </div>
      )}
      {showTrans && trans.status === 'loading' && (
        <div className="para-trans para-trans-skeleton" aria-label="翻译中">
          <span className="skeleton-line skeleton-line-1" />
          <span className="skeleton-line skeleton-line-2" />
        </div>
      )}
      {showTrans && trans.status === 'error' && (
        <button
          type="button"
          className="para-trans para-trans-error"
          onClick={() => retryParagraphTranslation(paragraph)}
        >
          翻译失败，点击重试
        </button>
      )}
    </div>
  );
});

/* 单章渲染。memo：追加/前插别的章节时，已有章节不会重新渲染 */
const ChapterView = memo(function ChapterView({ chapter }: { chapter: Chapter }) {
  return (
    <section className="chapter" data-chapter={chapter.index}>
      {chapter.paragraphs.map((p, i) => (
        <ParagraphView key={p.id} chapterIndex={chapter.index} index={i} paragraph={p} />
      ))}
    </section>
  );
});

/** 找出当前滚动容器顶部正在阅读的段落 DOM 元素 */
function findCurrentParagraphEl(container: HTMLElement): HTMLElement | null {
  const top = container.getBoundingClientRect().top;
  for (const section of Array.from(container.querySelectorAll<HTMLElement>('section.chapter'))) {
    if (section.getBoundingClientRect().bottom <= top) continue;
    for (const p of Array.from(section.children) as HTMLElement[]) {
      if (p.getBoundingClientRect().bottom > top + 8) {
        return p;
      }
    }
  }
  return null;
}

/** 找出当前滚动容器顶部正在阅读的段落 */
function findCurrentParagraph(
  container: HTMLElement,
): { chapterIndex: number; paragraphIndex: number } | null {
  const el = findCurrentParagraphEl(container);
  if (!el) return null;
  const section = el.parentElement;
  if (!section) return null;
  return {
    chapterIndex: Number(section.dataset.chapter),
    paragraphIndex: Number(el.dataset.pi),
  };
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
  const [barHidden, setBarHidden] = useState(false);
  const isWordCardOpen = useWordCardOpen();
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [translatorStatus, setTranslatorStatus] = useState<TranslatorStatus>(() =>
    getTranslatorStatus(),
  );

  const genRef = useRef(0); // 每次「重新打开」自增，丢弃过期的异步结果
  const loadingRef = useRef(false);
  const pendingRestoreRef = useRef<{ chapter: number; paragraph: number } | null>(null);
  const prependHeightRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const anchorRef = useRef<{ pid: string; offsetTop: number } | null>(null);
  const anchorRafRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const prevModeRef = useRef<TranslationMode>(settings.translationMode);
  const prevAnnotateConfigRef = useRef(
    `${settings.annotateEnabled}:${settings.vocabLevel}:${settings.vocabFreqThreshold}`,
  );

  // 共享段落观察器状态（不随 chapters 重建）
  const paraElementsRef = useRef<Map<HTMLElement, Paragraph>>(new Map());
  const visibleTimersRef = useRef<Map<string, number>>(new Map());
  const visibleIORef = useRef<IntersectionObserver | null>(null);
  const prefetchIORef = useRef<IntersectionObserver | null>(null);

  const commit = useCallback((list: Chapter[]) => {
    chaptersRef.current = list;
    setChapters(list);
  }, []);

  /* ---------- 锚点记录与恢复（与 openAt / loadPrev 通过标志位互斥） ---------- */
  const captureAnchor = useCallback(() => {
    const c = scrollRef.current;
    if (!c) return;
    const el = findCurrentParagraphEl(c);
    if (!el || !el.dataset.pid) return;
    anchorRef.current = {
      pid: el.dataset.pid,
      offsetTop: el.getBoundingClientRect().top - c.getBoundingClientRect().top,
    };
  }, []);

  const restoreAnchor = useCallback(() => {
    const c = scrollRef.current;
    const anchor = anchorRef.current;
    // 若正在执行 openAt 恢复或 loadPrev 前插补偿，跳过锚点恢复，避免双重补偿
    if (!c || !anchor || pendingRestoreRef.current !== null || prependHeightRef.current !== null) {
      return;
    }
    const el = c.querySelector<HTMLElement>(`[data-pid="${anchor.pid}"]`);
    if (!el) return;
    const currentOffset = el.getBoundingClientRect().top - c.getBoundingClientRect().top;
    const diff = currentOffset - anchor.offsetTop;
    if (Math.abs(diff) > 0.5) {
      c.scrollTop += diff;
    }
  }, []);

  /* ---------- 监听翻译引擎状态与 API Key ---------- */
  const checkApiKey = useCallback(async () => {
    const key = await getSetting<string>(SETTING_DEEPSEEK_API_KEY);
    setHasApiKey(typeof key === 'string' && key.trim().length > 0);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const key = await getSetting<string>(SETTING_DEEPSEEK_API_KEY);
      if (!cancelled) {
        setHasApiKey(typeof key === 'string' && key.trim().length > 0);
      }
    })();
    const unsubscribe = subscribeTranslatorStatus(setTranslatorStatus);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // 离开书籍（卸载组件）时取消所有未完成翻译与生词注释、关闭卡片并清理状态
  useEffect(() => {
    const unsubInvalidated = subscribeAnnotationsInvalidated(() => {
      const s = useReaderSettings.getState();
      if (!s.annotateEnabled || s.translationMode === 'translation') return;
      void refreshMountedAnnotations(
        Array.from(paraElementsRef.current.values()),
        s.vocabLevel,
        s.vocabFreqThreshold,
        captureAnchor,
      );
    });
    return () => {
      unsubInvalidated();
      closeWordCard();
      if (anchorRafRef.current !== null) {
        window.cancelAnimationFrame(anchorRafRef.current);
      }
      resetTranslationSession();
      resetAnnotationSession();
    };
  }, [captureAnchor]);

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

      const list = second ? [first, second] : [first];
      // 提前批量读取已缓存译文，使段落挂载时即呈现最终高度
      await hydrateChapterTranslations(list.flatMap((ch) => ch.paragraphs));
      if (gen !== genRef.current) return;

      pendingRestoreRef.current = { chapter: idx, paragraph: paragraphIndex };
      commit(list);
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
      await hydrateChapterTranslations(ch.paragraphs);
      if (gen !== genRef.current) return;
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
      await hydrateChapterTranslations(ch.paragraphs);
      if (gen !== genRef.current) return;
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
      captureAnchor();
      setReady(true);
      return;
    }

    if (prependHeightRef.current !== null) {
      c.scrollTop += c.scrollHeight - prependHeightRef.current;
      prependHeightRef.current = null;
      captureAnchor();
    }
  }, [chapters, captureAnchor]);

  /* ---------- 切换显示模式或生词标注设置后，一次性按锚点恢复滚动位置 ---------- */
  useLayoutEffect(() => {
    if (prevModeRef.current === settings.translationMode) return;
    prevModeRef.current = settings.translationMode;
    restoreAnchor();
  }, [settings.translationMode, restoreAnchor]);

  useLayoutEffect(() => {
    const nextKey = `${settings.annotateEnabled}:${settings.vocabLevel}:${settings.vocabFreqThreshold}`;
    if (prevAnnotateConfigRef.current === nextKey) return;
    prevAnnotateConfigRef.current = nextKey;
    restoreAnchor();
  }, [settings.annotateEnabled, settings.vocabLevel, settings.vocabFreqThreshold, restoreAnchor]);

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

  /* ---------- 共享段落翻译观察器（仅在模式或 Key/熔断状态变化时启停） ---------- */
  const registerParagraph = useCallback(
    (el: HTMLElement | null, prevEl: HTMLElement | null, paragraph: Paragraph) => {
      if (prevEl) {
        visibleIORef.current?.unobserve(prevEl);
        prefetchIORef.current?.unobserve(prevEl);
        paraElementsRef.current.delete(prevEl);
        const timer = visibleTimersRef.current.get(paragraph.hash);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          visibleTimersRef.current.delete(paragraph.hash);
        }
      }
      if (el) {
        paraElementsRef.current.set(el, paragraph);
        visibleIORef.current?.observe(el);
        prefetchIORef.current?.observe(el);
      }
    },
    [],
  );

  const providerResolved = settings.provider !== undefined || hasApiKey !== null;
  const effectiveProvider = resolveTranslationProvider(settings.provider, hasApiKey === true);
  const effectiveModel = resolveAiModel(settings.model);
  const [configVersion, setConfigVersion] = useState(0);

  useEffect(() => {
    if (!providerResolved) return;
    const changed = setActiveTranslationConfig(effectiveProvider, effectiveModel);
    if (changed && chaptersRef.current.length > 0) {
      const allParas = chaptersRef.current.flatMap((ch) => ch.paragraphs);
      void hydrateChapterTranslations(allParas);
    }
  }, [providerResolved, effectiveProvider, effectiveModel]);

  const canTranslate =
    settings.translationMode !== 'off' &&
    providerResolved &&
    (effectiveProvider !== 'ai' || hasApiKey === true) &&
    translatorStatus.state === 'ok';
  const canAnnotate =
    settings.annotateEnabled &&
    settings.translationMode !== 'translation' &&
    hasApiKey === true &&
    translatorStatus.state === 'ok';

  useEffect(() => {
    if (settings.translationMode === 'off') {
      cancelActiveTranslations();
    }
  }, [settings.translationMode]);

  useEffect(() => {
    if (!settings.annotateEnabled || settings.translationMode === 'translation') {
      cancelActiveAnnotations();
    }
  }, [settings.annotateEnabled, settings.translationMode]);

  useEffect(() => {
    clearAnnotationsForOtherConfigs(settings.vocabLevel, settings.vocabFreqThreshold);
  }, [settings.vocabLevel, settings.vocabFreqThreshold]);

  useEffect(() => {
    if (!ready || (!canTranslate && !canAnnotate)) return;
    const root = scrollRef.current;
    if (!root) return;

    const timers = visibleTimersRef.current;
    const elements = paraElementsRef.current;
    const vocabLevel = settings.vocabLevel;
    const vocabFreqThreshold = settings.vocabFreqThreshold;

    const clearDwellTimer = (hash: string) => {
      const id = timers.get(hash);
      if (id !== undefined) {
        window.clearTimeout(id);
        timers.delete(hash);
      }
    };

    // 视口内停留 200ms 才发 high 请求，避免快速滑动触发无效请求
    const visibleIO = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const p = elements.get(entry.target as HTMLElement);
          if (!p) continue;
          if (entry.isIntersecting) {
            if (!timers.has(p.hash)) {
              const id = window.setTimeout(() => {
                timers.delete(p.hash);
                if (canTranslate) {
                  requestParagraphTranslation(p, 'high');
                }
                if (canAnnotate) {
                  requestParagraphAnnotation(p, 'high', vocabLevel, vocabFreqThreshold);
                }
              }, VISIBLE_DWELL_MS);
              timers.set(p.hash, id);
            }
          } else {
            clearDwellTimer(p.hash);
          }
        }
      },
      { root, rootMargin: '0px' },
    );

    // 视口下方约 2 屏内低优先级预取；离开该范围则取消尚未发出的请求
    const prefetchIO = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const p = elements.get(entry.target as HTMLElement);
          if (!p) continue;
          if (entry.isIntersecting) {
            if (canTranslate) {
              requestParagraphTranslation(p, 'low');
            }
            if (canAnnotate) {
              requestParagraphAnnotation(p, 'low', vocabLevel, vocabFreqThreshold);
            }
          } else {
            clearDwellTimer(p.hash);
            if (canTranslate) {
              abortParagraphTranslation(p.hash);
            }
            if (canAnnotate) {
              abortParagraphAnnotation(p.hash, vocabLevel, vocabFreqThreshold);
            }
          }
        }
      },
      { root, rootMargin: '0px 0px 200% 0px' },
    );

    visibleIORef.current = visibleIO;
    prefetchIORef.current = prefetchIO;

    for (const el of elements.keys()) {
      visibleIO.observe(el);
      prefetchIO.observe(el);
    }

    return () => {
      visibleIO.disconnect();
      prefetchIO.disconnect();
      visibleIORef.current = null;
      prefetchIORef.current = null;
      for (const id of timers.values()) {
        window.clearTimeout(id);
      }
      timers.clear();
    };
  }, [
    ready,
    canTranslate,
    canAnnotate,
    effectiveProvider,
    effectiveModel,
    configVersion,
    settings.vocabLevel,
    settings.vocabFreqThreshold,
  ]);

  /* ---------- Esc 键唤出顶栏或关闭面板 ---------- */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (panel !== 'none') {
        setPanel('none');
      } else {
        setBarHidden(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [panel]);

  /* ---------- 更新顶部 2px 阅读进度线（直接驱动 transform: scaleX，零重渲染） ---------- */
  const updateProgressBar = useCallback(() => {
    const fill = progressFillRef.current;
    const c = scrollRef.current;
    const list = chaptersRef.current;
    if (!fill || !c || list.length === 0 || total <= 0) return;

    const scrollable = Math.max(1, c.scrollHeight - c.clientHeight);
    const localRatio = Math.min(1, Math.max(0, c.scrollTop / scrollable));
    const firstIdx = list[0].index;
    const ratio = Math.min(1, Math.max(0, (firstIdx + localRatio * list.length) / total));
    fill.style.transform = `scaleX(${ratio})`;
  }, [total]);

  /* ---------- 阅读进度与滚动锚点记录 ---------- */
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
    if (anchorRafRef.current === null) {
      anchorRafRef.current = window.requestAnimationFrame(() => {
        anchorRafRef.current = null;
        captureAnchor();
        updateProgressBar();

        const c = scrollRef.current;
        if (c) {
          const cur = c.scrollTop;
          const delta = cur - lastScrollTopRef.current;
          lastScrollTopRef.current = cur;
          if (cur <= 40 || delta < -4) {
            setBarHidden(false);
          } else if (delta > 4 && cur > 40) {
            setBarHidden(true);
          }
        }
      });
    }
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(saveProgress, 400);
  };

  useEffect(() => {
    if (ready) {
      if (scrollRef.current) {
        lastScrollTopRef.current = scrollRef.current.scrollTop;
      }
      updateProgressBar();
    }
  }, [ready, chapters, updateProgressBar]);

  const handleClose = () => {
    if (ready) saveProgress();
    onClose();
  };

  const cycleTranslationMode = () => {
    captureAnchor();
    const idx = MODE_ORDER.indexOf(settings.translationMode);
    const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    settings.update({ translationMode: next });
  };

  const toggleAnnotate = () => {
    captureAnchor();
    closeWordCard();
    settings.update({ annotateEnabled: !settings.annotateEnabled });
  };

  // 事件委托：在滚动容器上只挂一个 click 监听，点击 ruby.vocab-ruby（含 rt）弹出单词卡片
  const onScrollClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;

    const target = e.target as HTMLElement | null;
    const ruby = target?.closest<HTMLElement>('ruby.vocab-ruby');
    if (!ruby) return;

    const lemma = ruby.dataset.lemma;
    const paraEl = ruby.closest<HTMLElement>('.para');
    const hash = paraEl?.dataset.hash;
    if (!lemma || !hash) return;

    const s = useReaderSettings.getState();
    const wordInfo = getParagraphAnnotatedWord(hash, lemma, s.vocabLevel, s.vocabFreqThreshold);
    if (!wordInfo) return;

    openWordCard(wordInfo, ruby.getBoundingClientRect());
  };

  const translationContextValue = useMemo<ReaderTranslationContextValue>(
    () => ({ registerParagraph, restoreAnchor }),
    [registerParagraph, restoreAnchor],
  );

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

  const needsAiKey =
    (settings.translationMode !== 'off' && providerResolved && effectiveProvider === 'ai') ||
    settings.annotateEnabled;
  const showNoKeyBanner = needsAiKey && hasApiKey === false;
  const showBlockedBanner =
    (settings.translationMode !== 'off' || settings.annotateEnabled) &&
    !showNoKeyBanner &&
    translatorStatus.state === 'blocked';
  const effectiveBarHidden = barHidden && panel === 'none' && !isWordCardOpen;

  const onRootMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.clientY <= 48 && barHidden) {
      setBarHidden(false);
    }
  };

  return (
    <ReaderTranslationContext.Provider value={translationContextValue}>
      <div className="reader-root" style={cssVars} onMouseMove={onRootMouseMove}>
        <div className="reading-progress-track" aria-hidden="true">
          <div ref={progressFillRef} className="reading-progress-fill" />
        </div>

        <header className={`reader-bar${effectiveBarHidden ? ' hidden' : ''}`}>
          <button type="button" onClick={handleClose}>
            ← 书架
          </button>
          <div className="title">{book.title}</div>
          <button
            type="button"
            className={settings.annotateEnabled ? 'active' : undefined}
            onClick={toggleAnnotate}
            title="开启或关闭生词注释"
          >
            生词
          </button>
          <button
            type="button"
            onClick={cycleTranslationMode}
            title="切换翻译显示模式（原文 / 双语 / 仅译）"
          >
            {MODE_SHORT_LABEL[settings.translationMode]}
          </button>
          <button type="button" onClick={() => setPanel(panel === 'toc' ? 'none' : 'toc')}>
            目录
          </button>
          <button type="button" onClick={() => setPanel(panel === 'settings' ? 'none' : 'settings')}>
            Aa
          </button>
        </header>

        {(showNoKeyBanner || showBlockedBanner) && (
          <div className={`translate-banner${effectiveBarHidden ? ' bar-hidden' : ''}`}>
            <span className="translate-banner-text">
              {showNoKeyBanner
                ? '尚未填写 DeepSeek API Key，请先配置后再开启翻译。'
                : `翻译已暂停：请检查 API Key 或余额（${
                    translatorStatus.state === 'blocked' ? translatorStatus.reason : ''
                  }）`}
            </span>
            <button type="button" onClick={() => setPanel('settings')}>
              去设置
            </button>
          </div>
        )}

        <div className="reader-scroll" ref={scrollRef} onScroll={onScroll} onClick={onScrollClick}>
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

        {panel !== 'none' && (
          <div
            className="backdrop"
            onClick={() => {
              setPanel('none');
              void checkApiKey();
            }}
          />
        )}
        {panel === 'settings' && (
          <SettingsPanel
            onApiConfigSaved={() => {
              void checkApiKey();
              resetInMemoryTranslations();
              if (chaptersRef.current.length > 0) {
                const allParas = chaptersRef.current.flatMap((ch) => ch.paragraphs);
                void hydrateChapterTranslations(allParas);
              }
              setConfigVersion((v) => v + 1);
            }}
          />
        )}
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
        <WordCard bookId={book.id} />
      </div>
    </ReaderTranslationContext.Provider>
  );
}
