import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  APPEARANCE_LABELS,
  getAppearance,
  nextAppearance,
  setAppearance,
  subscribeAppearance,
  type AppearanceMode,
} from '../core/appearance';
import { db } from '../core/db';
import { deleteBook, importBookFile, listBooks } from '../core/library';
import { ACCEPT_FILE_TYPES, isSupportedBookFile } from '../core/parsers';
import { PdfImportError, type PdfImportProgress } from '../core/parsers/pdfImportTypes';
import type { Book, Progress } from '../core/types';
import { countSavedVocab } from '../vocab/vocabStore';
import Dropdown, { type DropdownOption } from '../reader/Dropdown';
import { getCoverPlaceholderStyle, type BookOpenRect } from './coverTheme';
import GuideModal from './GuideModal';
import './bookshelf.css';

interface Props {
  onOpen: (book: Book, rect: BookOpenRect) => void;
  onOpenVocab: () => void;
  onOpenBackup: () => void;
}

type FilterMode = 'all' | 'reading' | 'unread';
type SortMode = 'recentRead' | 'recentAdded' | 'title';
type ViewMode = 'grid' | 'list';

const SORT_OPTIONS: ReadonlyArray<DropdownOption<SortMode>> = [
  { key: 'recentRead', label: '最近阅读' },
  { key: 'recentAdded', label: '最近添加' },
  { key: 'title', label: '书名' },
];

interface ShelfPrefs {
  filter: FilterMode;
  sort: SortMode;
  view: ViewMode;
}

const PREFS_KEY = 'bookshelf-prefs';

function loadPrefs(): ShelfPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { filter: 'all', sort: 'recentRead', view: 'grid' };
    const parsed = JSON.parse(raw) as Partial<ShelfPrefs>;
    const filter: FilterMode =
      parsed.filter === 'reading' || parsed.filter === 'unread' ? parsed.filter : 'all';
    const sort: SortMode =
      parsed.sort === 'recentAdded' || parsed.sort === 'title' ? parsed.sort : 'recentRead';
    const view: ViewMode = parsed.view === 'list' ? 'list' : 'grid';
    return { filter, sort, view };
  } catch {
    return { filter: 'all', sort: 'recentRead', view: 'grid' };
  }
}

function savePrefs(prefs: ShelfPrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略隐私模式等存储限制
  }
}

function formatImportProgress(msg: string, detail?: PdfImportProgress): string {
  if (!detail) return msg;
  switch (detail.stage) {
    case 'loading':
    case 'sampling':
      return '正在打开 PDF…';
    case 'extracting':
      if (detail.currentPage && detail.totalPages) {
        return `正在读取 ${detail.currentPage}/${detail.totalPages} 页`;
      }
      return '正在读取 PDF…';
    case 'assembling':
      return '正在整理章节';
    case 'publishing':
    case 'done':
      return '正在保存';
    default:
      return msg;
  }
}

function isCancelledImportError(err: unknown): boolean {
  return err instanceof PdfImportError && err.code === 'CANCELLED';
}

function getProgressInfo(
  book: Book,
  progress: Progress | undefined,
): { hasProgress: boolean; percent: number; label: string } {
  if (!progress) {
    return { hasProgress: false, percent: 0, label: '未读' };
  }
  const total = book.chapters.length;
  const raw = total > 0 ? Math.round((progress.chapterIndex / total) * 100) : 0;
  const percent = Math.min(100, Math.max(0, raw));
  return {
    hasProgress: true,
    percent,
    label: percent === 0 ? '刚开始' : `约 ${percent}%`,
  };
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}

function ImportIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function MoreDotsIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

function GridIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="7" height="7" rx="1.2" />
      <rect x="14" y="3" width="7" height="7" rx="1.2" />
      <rect x="3" y="14" width="7" height="7" rx="1.2" />
      <rect x="14" y="14" width="7" height="7" rx="1.2" />
    </svg>
  );
}

function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M8 6h13M8 12h13M8 18h13" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </svg>
  );
}

function BookLineArtIcon() {
  return (
    <svg width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 11.5C8 9.6 9.6 8 11.5 8H24v32H11.5C9.6 40 8 38.4 8 36.5v-25Z" />
      <path d="M40 11.5C40 9.6 38.4 8 36.5 8H24v32h12.5c1.9 0 3.5-1.6 3.5-3.5v-25Z" />
      <path d="M14 16h5M14 21h5M29 16h5M29 21h5" />
    </svg>
  );
}

function AppearanceIcon({ mode }: { mode: AppearanceMode }) {
  if (mode === 'dark') {
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function BookCover({ book, className }: { book: Book; className?: string }) {
  return (
    <span
      className={`bs-cover-frame${className ? ` ${className}` : ''}`}
      data-book-cover={book.id}
    >
      {book.cover ? (
        <img
          className="book-cover-img"
          src={book.cover}
          alt=""
          loading="lazy"
          decoding="async"
        />
      ) : (
        <span className="book-cover-fallback" style={getCoverPlaceholderStyle(book.title)}>
          <span className="book-cover-frame" aria-hidden="true" />
          <span className="book-cover-title">{book.title}</span>
          {book.author && <span className="book-cover-author">{book.author}</span>}
        </span>
      )}
    </span>
  );
}

export default function Bookshelf({ onOpen, onOpenVocab, onOpenBackup }: Props) {
  const [books, setBooks] = useState<Book[]>([]);
  const [progressMap, setProgressMap] = useState<Map<string, Progress>>(() => new Map());
  const [continueVocabCount, setContinueVocabCount] = useState(0);
  const [vocabCount, setVocabCount] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const [prefs, setPrefs] = useState<ShelfPrefs>(() => loadPrefs());
  const [appearance, setAppearanceState] = useState<AppearanceMode>(() => getAppearance());
  const [query, setQuery] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [openMenuBookId, setOpenMenuBookId] = useState<string | null>(null);

  const [importing, setImporting] = useState(false);
  const [canCancelImport, setCanCancelImport] = useState(false);
  const [cancellingImport, setCancellingImport] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement>(null);
  const moreWrapRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreFirstItemRef = useRef<HTMLButtonElement>(null);
  const activeBookMenuWrapRef = useRef<HTMLDivElement>(null);
  const activeBookMenuDeleteRef = useRef<HTMLButtonElement>(null);
  const bookMenuTriggersRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const dragCounterRef = useRef(0);
  const importingRef = useRef(false);
  const importAbortRef = useRef<AbortController | null>(null);
  const activeImportToastRef = useRef<string | null>(null);
  const busyNoticeTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const themeTransitionIdRef = useRef(0);

  // 监听跨窗口外观设置变化
  useEffect(() => subscribeAppearance(setAppearanceState), []);

  const handleCycleAppearance = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      const next = nextAppearance(appearance);
      const applyNext = () => {
        setAppearance(next);
        setAppearanceState(next);
      };

      const startVT = (
        document as Document & {
          startViewTransition?: (cb: () => void) => {
            ready: Promise<void>;
            finished: Promise<void>;
          };
        }
      ).startViewTransition;

      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof startVT !== 'function' || reducedMotion) {
        applyNext();
        return;
      }

      const isShrinking = appearance === 'dark' && next === 'light';

      const rect = e.currentTarget.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const endRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      );

      const transitionId = ++themeTransitionIdRef.current;
      document.documentElement.setAttribute(
        'data-theme-transition',
        isShrinking ? 'shrink' : 'expand',
      );
      document.documentElement.classList.add('theme-transitioning');

      const transition = startVT.call(document, () => {
        flushSync(() => {
          applyNext();
        });
      });

      transition.ready
        .then(() => {
          if (isShrinking) {
            document.documentElement.animate(
              {
                clipPath: [
                  `circle(${endRadius}px at ${x}px ${y}px)`,
                  `circle(0px at ${x}px ${y}px)`,
                ],
              },
              {
                duration: 400,
                easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
                fill: 'forwards',
                pseudoElement: '::view-transition-old(root)',
              },
            );
          } else {
            document.documentElement.animate(
              {
                clipPath: [
                  `circle(0px at ${x}px ${y}px)`,
                  `circle(${endRadius}px at ${x}px ${y}px)`,
                ],
              },
              {
                duration: 420,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                fill: 'forwards',
                pseudoElement: '::view-transition-new(root)',
              },
            );
          }
        })
        .catch(() => {
          // 连续快速点击导致前一次过渡被跳过时静默忽略
        });

      transition.finished
        .finally(() => {
          if (themeTransitionIdRef.current === transitionId) {
            document.documentElement.removeAttribute('data-theme-transition');
            document.documentElement.classList.remove('theme-transitioning');
          }
        })
        .catch(() => {
          // 忽略跳过异常
        });
    },
    [appearance],
  );

  const showToast = useCallback((message: string, autoClearMs?: number) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(message);
    if (autoClearMs && autoClearMs > 0) {
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, autoClearMs);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (busyNoticeTimerRef.current !== null) {
        window.clearTimeout(busyNoticeTimerRef.current);
      }
      importAbortRef.current?.abort();
    };
  }, []);

  const cancelCurrentImport = useCallback(() => {
    const controller = importAbortRef.current;
    if (!controller || controller.signal.aborted) return;
    setCancellingImport(true);
    if (busyNoticeTimerRef.current !== null) {
      window.clearTimeout(busyNoticeTimerRef.current);
      busyNoticeTimerRef.current = null;
    }
    const cancellingMsg = '正在取消导入…';
    activeImportToastRef.current = cancellingMsg;
    showToast(cancellingMsg);
    controller.abort();
  }, [showToast]);

  // 导入进行中按 Esc 也可取消（不干扰弹窗或菜单里的 Esc 用途）
  useEffect(() => {
    if (!importing || !canCancelImport) return;
    function handleImportEscape(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (guideOpen || openMenuBookId || moreMenuOpen) return;
      e.preventDefault();
      cancelCurrentImport();
    }
    document.addEventListener('keydown', handleImportEscape);
    return () => {
      document.removeEventListener('keydown', handleImportEscape);
    };
  }, [importing, canCancelImport, guideOpen, openMenuBookId, moreMenuOpen, cancelCurrentImport]);

  const fetchShelfData = useCallback(async () => {
    const [list, allProgress, totalVocab] = await Promise.all([
      listBooks(),
      db.progress.toArray(),
      countSavedVocab(),
    ]);
    const pMap = new Map<string, Progress>();
    for (const p of allProgress) {
      pMap.set(p.bookId, p);
    }

    const bookIds = new Set(list.map((b) => b.id));
    let latest: Progress | null = null;
    for (const p of allProgress) {
      if (!bookIds.has(p.bookId)) continue;
      if (!latest || p.updatedAt > latest.updatedAt) {
        latest = p;
      }
    }

    const bookVocab = latest
      ? await db.vocab
          .filter((v) => v.bookId === latest.bookId && v.saved === true)
          .count()
      : 0;

    return { list, pMap, totalVocab, bookVocab };
  }, []);

  const refresh = useCallback(async () => {
    const data = await fetchShelfData();
    setBooks(data.list);
    setProgressMap(data.pMap);
    setVocabCount(data.totalVocab);
    setContinueVocabCount(data.bookVocab);
    setLoaded(true);
  }, [fetchShelfData]);

  useEffect(() => {
    let cancelled = false;
    void fetchShelfData().then((data) => {
      if (cancelled) return;
      setBooks(data.list);
      setProgressMap(data.pMap);
      setVocabCount(data.totalVocab);
      setContinueVocabCount(data.bookVocab);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [fetchShelfData]);

  const updatePrefs = useCallback((patch: Partial<ShelfPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePrefs(next);
      return next;
    });
  }, []);

  // 打开「更多」菜单时将焦点移到第一项
  useEffect(() => {
    if (!moreMenuOpen) return;
    const raf = window.requestAnimationFrame(() => {
      moreFirstItemRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [moreMenuOpen]);

  // 打开卡片「…」菜单时将焦点移到删除项
  useEffect(() => {
    if (!openMenuBookId) return;
    const raf = window.requestAnimationFrame(() => {
      activeBookMenuDeleteRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [openMenuBookId]);

  // 菜单：点击外部关闭 & Esc 关闭并恢复焦点
  useEffect(() => {
    if (!moreMenuOpen && !openMenuBookId) return;

    function handlePointerDown(e: MouseEvent) {
      const target = e.target as Node;
      if (moreMenuOpen && moreWrapRef.current && !moreWrapRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
      if (
        openMenuBookId &&
        activeBookMenuWrapRef.current &&
        !activeBookMenuWrapRef.current.contains(target)
      ) {
        setOpenMenuBookId(null);
      }
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (openMenuBookId) {
        const trigger = bookMenuTriggersRef.current.get(openMenuBookId);
        setOpenMenuBookId(null);
        trigger?.focus();
      } else if (moreMenuOpen) {
        setMoreMenuOpen(false);
        moreTriggerRef.current?.focus();
      }
    }

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [moreMenuOpen, openMenuBookId]);

  const importFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      if (importingRef.current) {
        if (busyNoticeTimerRef.current !== null) {
          window.clearTimeout(busyNoticeTimerRef.current);
          busyNoticeTimerRef.current = null;
        }
        showToast('当前正在导入，请等待完成或先点击取消导入');
        busyNoticeTimerRef.current = window.setTimeout(() => {
          busyNoticeTimerRef.current = null;
          if (importingRef.current && activeImportToastRef.current) {
            showToast(activeImportToastRef.current);
          }
        }, 2200);
        return;
      }

      const supportedFiles = files.filter((f) => isSupportedBookFile(f.name));
      const skipped = files.length - supportedFiles.length;
      if (supportedFiles.length === 0) {
        showToast('暂不支持该格式', 3600);
        return;
      }

      const controller = new AbortController();
      importAbortRef.current = controller;
      importingRef.current = true;
      setImporting(true);
      setCancellingImport(false);
      let okCount = 0;
      let existedCount = 0;
      let updatedCoverCount = 0;
      let lastTitle = '';
      let lastImportNote: string | undefined;
      let cancelledInBatch = false;
      const errors: string[] = [];

      try {
        for (let i = 0; i < supportedFiles.length; i++) {
          if (controller.signal.aborted) {
            cancelledInBatch = true;
            break;
          }
          const f = supportedFiles[i];
          const isPdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
          setCanCancelImport(isPdf || supportedFiles.length > 1);
          const prefix = supportedFiles.length > 1 ? `(${i + 1}/${supportedFiles.length}) ` : '';
          const initialMsg =
            supportedFiles.length > 1
              ? `正在导入 (${i + 1}/${supportedFiles.length})：${f.name}`
              : isPdf
                ? '正在打开 PDF…'
                : `正在解析：${f.name}`;
          activeImportToastRef.current = initialMsg;
          showToast(initialMsg);
          try {
            const res = await importBookFile(f, {
              signal: controller.signal,
              onProgress: (msg, detail) => {
                if (controller.signal.aborted) return;
                const formatted = `${prefix}${formatImportProgress(msg, detail)}`;
                activeImportToastRef.current = formatted;
                if (busyNoticeTimerRef.current === null) {
                  showToast(formatted);
                }
              },
            });
            lastTitle = res.book.title;
            lastImportNote = res.importNote;
            if (res.alreadyExisted) {
              existedCount++;
              if (res.coverUpdated) updatedCoverCount++;
            } else {
              okCount++;
            }
            // 取消与发布完成竞争：若当前文件已发布成功，则保留其实际结果；
            // 仅当后续还有未开始文件时中断整批并按取消提示汇总。
            if (controller.signal.aborted && i < supportedFiles.length - 1) {
              cancelledInBatch = true;
              break;
            }
          } catch (err) {
            if (isCancelledImportError(err)) {
              cancelledInBatch = true;
              break;
            }
            console.error('[import] 文件解析失败：', f.name, err);
            errors.push(`${f.name}：${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (busyNoticeTimerRef.current !== null) {
          window.clearTimeout(busyNoticeTimerRef.current);
          busyNoticeTimerRef.current = null;
        }
        await refresh();

        if (cancelledInBatch) {
          if (okCount > 0) {
            showToast(`已取消，已导入 ${okCount} 本`, 3800);
          } else {
            showToast('已取消导入', 3200);
          }
        } else if (supportedFiles.length === 1 && skipped === 0 && errors.length === 0) {
          if (okCount === 1) {
            showToast(
              lastImportNote
                ? `已导入《${lastTitle}》（${lastImportNote}）`
                : `已导入《${lastTitle}》`,
              3800,
            );
          } else if (updatedCoverCount === 1) {
            showToast(`《${lastTitle}》已在书架中，已更新封面`, 3500);
          } else {
            showToast(`《${lastTitle}》已在书架中`, 3500);
          }
        } else if (supportedFiles.length === 1 && skipped === 0 && errors.length === 1) {
          showToast(errors[0], 4500);
        } else {
          const parts: string[] = [];
          if (okCount > 0) {
            parts.push(
              okCount === 1 && lastImportNote
                ? `已导入 1 本（${lastImportNote}）`
                : `已导入 ${okCount} 本`,
            );
          }
          if (existedCount > 0) parts.push(`已有 ${existedCount} 本`);
          if (skipped > 0) parts.push(`忽略 ${skipped} 个不支持的文件`);
          if (errors.length > 0) {
            parts.push(errors.length === 1 ? `失败 1 本（${errors[0]}）` : `失败 ${errors.length} 本`);
          }
          showToast(parts.join('，'), 4500);
        }
      } catch (err) {
        console.error('[import] 导入流程异常：', err);
        showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`, 4500);
      } finally {
        if (busyNoticeTimerRef.current !== null) {
          window.clearTimeout(busyNoticeTimerRef.current);
          busyNoticeTimerRef.current = null;
        }
        importAbortRef.current = null;
        activeImportToastRef.current = null;
        importingRef.current = false;
        setImporting(false);
        setCanCancelImport(false);
        setCancellingImport(false);
      }
    },
    [refresh, showToast],
  );

  // 全局拖放导入（不拦截 drop，防闪烁）
  useEffect(() => {
    function hasFiles(e: DragEvent): boolean {
      return Array.from(e.dataTransfer?.types ?? []).includes('Files');
    }

    function onDragEnter(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current++;
      setDragging(true);
    }

    function onDragOver(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    }

    function onDragLeave(e: DragEvent) {
      if (!hasFiles(e)) return;
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setDragging(false);
    }

    function onDrop(e: DragEvent) {
      e.preventDefault();
      dragCounterRef.current = 0;
      setDragging(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void importFiles(e.dataTransfer.files);
      }
    }

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [importFiles]);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files && files.length > 0) {
      void importFiles(files);
    }
    e.target.value = '';
  }

  function handleOpenFromContainer(book: Book, container: HTMLElement) {
    setOpenMenuBookId(null);
    const coverEl = container.querySelector<HTMLElement>('.bs-cover-frame') ?? container;
    const domRect = coverEl.getBoundingClientRect();
    onOpen(book, {
      top: domRect.top,
      left: domRect.left,
      width: domRect.width,
      height: domRect.height,
    });
  }

  async function handleDelete(book: Book) {
    setOpenMenuBookId(null);
    if (!confirm(`确定删除《${book.title}》？`)) return;
    await deleteBook(book.id);
    await refresh();
    showToast(`已删除《${book.title}》`, 3000);
  }

  // 「继续阅读」目标书籍：progress 中 updatedAt 最近且仍在书架中
  const continueEntry = useMemo<{ book: Book; progress: Progress } | null>(() => {
    let bestBook: Book | null = null;
    let bestProgress: Progress | null = null;
    for (const book of books) {
      const p = progressMap.get(book.id);
      if (!p) continue;
      if (!bestProgress || p.updatedAt > bestProgress.updatedAt) {
        bestBook = book;
        bestProgress = p;
      }
    }
    return bestBook && bestProgress ? { book: bestBook, progress: bestProgress } : null;
  }, [books, progressMap]);

  // 搜索 + 筛选 + 排序
  const displayedBooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = books.filter((book) => {
      const hasProg = progressMap.has(book.id);
      if (prefs.filter === 'reading' && !hasProg) return false;
      if (prefs.filter === 'unread' && hasProg) return false;
      if (!q) return true;
      return (
        book.title.toLowerCase().includes(q) ||
        (book.author ?? '').toLowerCase().includes(q)
      );
    });

    return filtered.sort((a, b) => {
      if (prefs.sort === 'title') {
        return a.title.localeCompare(b.title, 'zh-CN');
      }
      if (prefs.sort === 'recentAdded') {
        return b.addedAt - a.addedAt;
      }
      // recentRead：有阅读记录的优先按 updatedAt 降序，其次按 addedAt 降序
      const pa = progressMap.get(a.id);
      const pb = progressMap.get(b.id);
      if (pa && pb) return pb.updatedAt - pa.updatedAt;
      if (pa) return -1;
      if (pb) return 1;
      return b.addedAt - a.addedAt;
    });
  }, [books, progressMap, prefs.filter, prefs.sort, query]);

  const showContinueSection =
    continueEntry !== null && query.trim() === '' && prefs.filter === 'all';

  const continueProgressInfo = continueEntry
    ? getProgressInfo(continueEntry.book, continueEntry.progress)
    : null;

  return (
    <div className="bookshelf-page" data-shelf-ready={loaded ? 'true' : undefined}>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT_FILE_TYPES}
        multiple
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      <header className="bs-header">
        <div className="bs-header-inner">
          <h1 className="bs-brand">双语阅读器</h1>

          <div className="bs-header-actions">
            <div className="bs-search-box bs-desktop-only">
              <span className="bs-search-icon">
                <SearchIcon />
              </span>
              <input
                type="search"
                className="bs-search-input"
                placeholder="搜索书名或作者"
                aria-label="搜索书名或作者"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="bs-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                >
                  <CloseIcon />
                </button>
              )}
            </div>

            <button
              type="button"
              className="bs-btn bs-icon-btn bs-mobile-search-toggle"
              aria-label={mobileSearchOpen ? '收起搜索框' : '搜索书籍'}
              aria-expanded={mobileSearchOpen}
              onClick={() => {
                setMobileSearchOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    window.requestAnimationFrame(() => {
                      mobileSearchInputRef.current?.focus();
                    });
                  }
                  return next;
                });
              }}
            >
              <SearchIcon />
            </button>

            <button
              type="button"
              className="bs-btn bs-btn-primary"
              disabled={importing}
              onClick={() => inputRef.current?.click()}
            >
              <ImportIcon />
              <span>{importing ? '导入中' : '导入'}</span>
            </button>

            <button
              type="button"
              className="bs-btn bs-desktop-only"
              onClick={onOpenVocab}
            >
              生词本（{vocabCount}）
            </button>

            <button
              type="button"
              className="bs-btn bs-desktop-only"
              onClick={onOpenBackup}
            >
              备份与恢复
            </button>

            <button
              type="button"
              className="bs-btn bs-desktop-only"
              onClick={() => setGuideOpen(true)}
            >
              使用指南
            </button>

            <button
              type="button"
              className="bs-btn bs-icon-btn bs-desktop-only"
              aria-label={`外观：${APPEARANCE_LABELS[appearance]}（点击切换为${APPEARANCE_LABELS[nextAppearance(appearance)]}）`}
              title={`外观：${APPEARANCE_LABELS[appearance]}（点击切换为${APPEARANCE_LABELS[nextAppearance(appearance)]}）`}
              onClick={handleCycleAppearance}
            >
              <AppearanceIcon mode={appearance} />
            </button>

            <div className="bs-more-wrap" ref={moreWrapRef}>
              <button
                ref={moreTriggerRef}
                type="button"
                className="bs-btn bs-icon-btn"
                aria-label="更多功能"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((v) => !v)}
              >
                <MoreDotsIcon />
              </button>

              {moreMenuOpen && (
                <div className="bs-popover-menu" role="menu">
                  <button
                    ref={moreFirstItemRef}
                    type="button"
                    role="menuitem"
                    className="bs-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenVocab();
                    }}
                  >
                    生词本（{vocabCount}）
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="bs-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenBackup();
                    }}
                  >
                    备份与恢复
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="bs-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setGuideOpen(true);
                    }}
                  >
                    使用指南
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="bs-menu-item"
                    onClick={handleCycleAppearance}
                  >
                    <AppearanceIcon mode={appearance} />
                    <span>外观：{APPEARANCE_LABELS[appearance]}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {mobileSearchOpen && (
          <div className="bs-mobile-search-row">
            <div className="bs-search-box">
              <span className="bs-search-icon">
                <SearchIcon />
              </span>
              <input
                ref={mobileSearchInputRef}
                type="search"
                className="bs-search-input"
                placeholder="搜索书名或作者"
                aria-label="搜索书名或作者"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="bs-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                >
                  <CloseIcon />
                </button>
              )}
            </div>
          </div>
        )}
      </header>

      <main className="bs-main">
        {loaded && books.length === 0 ? (
          <button
            type="button"
            className="bs-empty-drop"
            disabled={importing}
            onClick={() => inputRef.current?.click()}
          >
            <span className="bs-empty-icon">
              <BookLineArtIcon />
            </span>
            <span className="bs-empty-title">拖入电子书，或点击导入</span>
            <span className="bs-empty-sub">
              支持 EPUB / TXT / FB2 / RTF 及文字版 PDF（提取正文重排，暂不支持扫描版与加密文件）
            </span>
          </button>
        ) : (
          <>
            {showContinueSection && continueEntry && continueProgressInfo && (
              <section className="bs-continue-section" aria-label="继续阅读">
                <button
                  type="button"
                  className="bs-continue-card"
                  onClick={(e) => handleOpenFromContainer(continueEntry.book, e.currentTarget)}
                >
                  <BookCover book={continueEntry.book} className="bs-continue-cover" />
                  <span className="bs-continue-body">
                    <span>
                      <span className="bs-continue-title">{continueEntry.book.title}</span>
                      {continueEntry.book.author && (
                        <span className="bs-continue-author">{continueEntry.book.author}</span>
                      )}
                    </span>

                    <span className="bs-continue-progress-row">
                      <span className="bs-progress-track" aria-hidden="true">
                        <span
                          className="bs-progress-fill"
                          style={{ width: `${continueProgressInfo.percent}%` }}
                        />
                      </span>
                      <span className="bs-progress-label">{continueProgressInfo.label}</span>
                    </span>

                    <span className="bs-continue-footer">
                      <span className="bs-continue-cta">继续阅读</span>
                      {continueVocabCount > 0 && (
                        <span className="bs-continue-vocab">
                          本书生词 {continueVocabCount} 个
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              </section>
            )}

            {books.length > 0 && (
              <div className="bs-toolbar">
                <div className="bs-filter-group" role="tablist" aria-label="书籍筛选">
                  {(
                    [
                      ['all', '全部'],
                      ['reading', '在读'],
                      ['unread', '未读'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={prefs.filter === value}
                      className={`bs-filter-tab${prefs.filter === value ? ' active' : ''}`}
                      onClick={() => updatePrefs({ filter: value })}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="bs-toolbar-right">
                  <Dropdown
                    className="bs-sort-dropdown"
                    menuClassName="bs-sort-dropdown-menu"
                    align="right"
                    ariaLabel="排序方式"
                    value={prefs.sort}
                    options={SORT_OPTIONS}
                    onChange={(next) => updatePrefs({ sort: next })}
                  />

                  <div className="bs-view-toggle" role="group" aria-label="视图切换">
                    <button
                      type="button"
                      className={`bs-view-btn${prefs.view === 'grid' ? ' active' : ''}`}
                      aria-label="网格视图"
                      aria-pressed={prefs.view === 'grid'}
                      onClick={() => updatePrefs({ view: 'grid' })}
                    >
                      <GridIcon />
                    </button>
                    <button
                      type="button"
                      className={`bs-view-btn${prefs.view === 'list' ? ' active' : ''}`}
                      aria-label="列表视图"
                      aria-pressed={prefs.view === 'list'}
                      onClick={() => updatePrefs({ view: 'list' })}
                    >
                      <ListIcon />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {books.length > 0 && displayedBooks.length === 0 ? (
              <div className="bs-empty-filter">
                <span>没有找到匹配的书</span>
                <button
                  type="button"
                  className="bs-btn"
                  onClick={() => {
                    setQuery('');
                    updatePrefs({ filter: 'all' });
                  }}
                >
                  清除筛选
                </button>
              </div>
            ) : prefs.view === 'grid' ? (
              <div className="bs-grid">
                {displayedBooks.map((book) => {
                  const prog = getProgressInfo(book, progressMap.get(book.id));
                  const menuOpen = openMenuBookId === book.id;
                  return (
                    <div key={book.id} className="bs-card">
                      <button
                        type="button"
                        className="bs-card-open"
                        onClick={(e) => handleOpenFromContainer(book, e.currentTarget)}
                      >
                        <BookCover book={book} />
                        <span className="bs-card-info">
                          <span className="bs-card-title">{book.title}</span>
                          {book.author && (
                            <span className="bs-card-author">{book.author}</span>
                          )}
                          <span className="bs-card-progress-row">
                            <span className="bs-card-progress" aria-hidden="true">
                              <span
                                className="bs-progress-fill"
                                style={{ width: `${prog.percent}%` }}
                              />
                            </span>
                            <span className="bs-card-progress-label">{prog.label}</span>
                          </span>
                        </span>
                      </button>

                      <div
                        className={`bs-card-menu-wrap${menuOpen ? ' open' : ''}`}
                        ref={menuOpen ? activeBookMenuWrapRef : null}
                      >
                        <button
                          ref={(el) => {
                            if (el) bookMenuTriggersRef.current.set(book.id, el);
                            else bookMenuTriggersRef.current.delete(book.id);
                          }}
                          type="button"
                          className="bs-card-menu-btn"
                          aria-label={`更多操作：${book.title}`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={() =>
                            setOpenMenuBookId((cur) => (cur === book.id ? null : book.id))
                          }
                        >
                          <span className="bs-card-menu-dot">
                            <MoreDotsIcon />
                          </span>
                        </button>

                        {menuOpen && (
                          <div className="bs-popover-menu" role="menu">
                            <button
                              ref={activeBookMenuDeleteRef}
                              type="button"
                              role="menuitem"
                              className="bs-menu-item bs-menu-item-danger"
                              onClick={() => void handleDelete(book)}
                            >
                              <TrashIcon />
                              <span>删除</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="bs-list">
                {displayedBooks.map((book) => {
                  const prog = getProgressInfo(book, progressMap.get(book.id));
                  const menuOpen = openMenuBookId === book.id;
                  return (
                    <div key={book.id} className="bs-list-row">
                      <button
                        type="button"
                        className="bs-list-open"
                        onClick={(e) => handleOpenFromContainer(book, e.currentTarget)}
                      >
                        <BookCover book={book} className="bs-list-cover" />
                        <span className="bs-list-info">
                          <span className="bs-list-title">{book.title}</span>
                          {book.author && (
                            <span className="bs-list-author">{book.author}</span>
                          )}
                        </span>
                        <span className="bs-list-progress">
                          <span className="bs-progress-track" aria-hidden="true">
                            <span
                              className="bs-progress-fill"
                              style={{ width: `${prog.percent}%` }}
                            />
                          </span>
                          <span className="bs-progress-label">{prog.label}</span>
                        </span>
                      </button>

                      <div
                        className="bs-list-menu-wrap"
                        ref={menuOpen ? activeBookMenuWrapRef : null}
                      >
                        <button
                          ref={(el) => {
                            if (el) bookMenuTriggersRef.current.set(book.id, el);
                            else bookMenuTriggersRef.current.delete(book.id);
                          }}
                          type="button"
                          className="bs-list-menu-btn"
                          aria-label={`更多操作：${book.title}`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={() =>
                            setOpenMenuBookId((cur) => (cur === book.id ? null : book.id))
                          }
                        >
                          <MoreDotsIcon />
                        </button>

                        {menuOpen && (
                          <div className="bs-popover-menu" role="menu">
                            <button
                              ref={activeBookMenuDeleteRef}
                              type="button"
                              role="menuitem"
                              className="bs-menu-item bs-menu-item-danger"
                              onClick={() => void handleDelete(book)}
                            >
                              <TrashIcon />
                              <span>删除</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </main>

      {dragging && (
        <div className="bs-drop-overlay" aria-hidden="true">
          <div className="bs-drop-box">
            <span className="bs-empty-icon">
              <BookLineArtIcon />
            </span>
            <div className="bs-drop-title">松开鼠标导入电子书</div>
            <div className="bs-drop-sub">
              支持 EPUB / TXT / FB2 / RTF 及文字版 PDF（提取正文重排，暂不支持扫描版与加密文件）
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          className={`bs-toast${importing && canCancelImport ? ' bs-toast-interactive' : ''}`}
          role="status"
          aria-live="polite"
        >
          <span className="bs-toast-text">{toast}</span>
          {importing && canCancelImport && (
            <button
              type="button"
              className="bs-toast-cancel"
              onClick={cancelCurrentImport}
              disabled={cancellingImport}
            >
              取消导入
            </button>
          )}
        </div>
      )}

      <GuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  );
}
