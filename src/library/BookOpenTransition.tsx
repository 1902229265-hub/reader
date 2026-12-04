import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Book } from '../core/types';
import { THEMES, useReaderSettings } from '../reader/useReaderSettings';
import { getCoverPlaceholderStyle, type BookOpenRect } from './coverTheme';

export type BookTransitionDirection = 'open' | 'close';

export type BookTransitionPayload =
  | {
      direction: 'open';
      book: Book;
      rect: BookOpenRect;
    }
  | {
      direction: 'close';
      book: Book;
    };

/** 兼容旧命名导出 */
export type BookOpenPayload = BookTransitionPayload;

interface Props {
  payload: BookTransitionPayload;
  onCovered: () => void;
  onDone: () => void;
}

type Phase = 'init' | 'expanding' | 'covered' | 'shrinking' | 'fading' | 'revealing';

const EXPAND_MS = 240;
const SHRINK_MS = 240;
const HOLD_MS = 50;
const OPEN_CLEANUP_MS = 450;
const CLOSE_REVEAL_MS = 90;
const FADE_FALLBACK_MS = 150;
const WAIT_SHELF_MAX_MS = 180;
const CLOSE_FALLBACK_MS = 750;
const REDUCED_CLEANUP_MS = 120;

function isRectInViewport(rect: DOMRect, vw: number, vh: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.top < vh &&
    rect.right > 0 &&
    rect.left < vw
  );
}

function findCoverElement(bookId: string): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>('[data-book-cover]'),
  ).filter((el) => el.dataset.bookCover === bookId);
  if (candidates.length === 0) return null;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const visible = candidates.find((el) =>
    isRectInViewport(el.getBoundingClientRect(), vw, vh),
  );
  return visible ?? candidates[0];
}

function resolveTargetRect(bookId: string): BookOpenRect | null {
  const el = findCoverElement(bookId);
  if (!el) return null;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let rect = el.getBoundingClientRect();

  if (!isRectInViewport(rect, vw, vh)) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    rect = el.getBoundingClientRect();
  }

  if (!isRectInViewport(rect, vw, vh)) return null;
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
}

function toInsetClip(rect: BookOpenRect, vw: number, vh: number): string {
  const insetTop = Math.max(0, rect.top);
  const insetLeft = Math.max(0, rect.left);
  const insetRight = Math.max(0, vw - (rect.left + rect.width));
  const insetBottom = Math.max(0, vh - (rect.top + rect.height));
  return `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px round 10px)`;
}

export default function BookOpenTransition({ payload, onCovered, onDone }: Props) {
  const [reducedMotion] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const [phase, setPhase] = useState<Phase>(() =>
    payload.direction === 'close' ? 'covered' : 'init',
  );
  const [targetRect, setTargetRect] = useState<BookOpenRect | null>(null);

  // 稳定回调引用，避免外部重渲染重置定时器
  const onCoveredRef = useRef(onCovered);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onCoveredRef.current = onCovered;
    onDoneRef.current = onDone;
  }, [onCovered, onDone]);

  // 同步读取当前保存的阅读器主题背景色，确保夜间/护眼模式绝不闪白
  const theme = THEMES[useReaderSettings.getState().theme];
  const { direction, book } = payload;

  useEffect(() => {
    let raf1 = 0;
    let raf2 = 0;
    let raf3 = 0;
    let coverTimer = 0;
    let revealTimer = 0;
    let doneTimer = 0;
    let fallbackTimer = 0;
    let finished = false;

    const finishOnce = () => {
      if (finished) return;
      finished = true;
      onDoneRef.current();
    };

    if (reducedMotion) {
      onCoveredRef.current();
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setPhase('revealing');
        });
      });
      doneTimer = window.setTimeout(finishOnce, REDUCED_CLEANUP_MS);

      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
        window.clearTimeout(doneTimer);
      };
    }

    if (direction === 'open') {
      // 双 requestAnimationFrame 确保初始裁切帧稳定绘制后再开始展开
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setPhase('expanding');
        });
      });

      // 阶段二（240ms）：画布已铺满视口，静默切换到阅读页
      coverTimer = window.setTimeout(() => {
        onCoveredRef.current();
      }, EXPAND_MS);

      // 停留 50ms 让阅读页完成挂载与 openAt 定位，随后 140ms 平滑淡出画布
      revealTimer = window.setTimeout(() => {
        setPhase('revealing');
      }, EXPAND_MS + HOLD_MS);

      // 450ms 安全兜底彻底清理，防止任何情况下残留遮挡
      doneTimer = window.setTimeout(finishOnce, OPEN_CLEANUP_MS);

      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
        window.clearTimeout(coverTimer);
        window.clearTimeout(revealTimer);
        window.clearTimeout(doneTimer);
      };
    }

    // 反向关闭动效：先铺满视口遮住阅读器，在 onCovered 切回书架，待封面就绪后收缩回封面
    fallbackTimer = window.setTimeout(finishOnce, CLOSE_FALLBACK_MS);

    raf1 = window.requestAnimationFrame(() => {
      onCoveredRef.current();
      const waitStart = performance.now();

      const waitForShelf = () => {
        const shelfReady = Boolean(
          document.querySelector('.bookshelf-page[data-shelf-ready="true"]'),
        );
        if (!shelfReady && performance.now() - waitStart < WAIT_SHELF_MAX_MS) {
          raf2 = window.requestAnimationFrame(waitForShelf);
          return;
        }

        // 书架数据就绪后再等一帧读取最终布局后的封面位置
        raf2 = window.requestAnimationFrame(() => {
          const rect = resolveTargetRect(book.id);
          if (!rect) {
            setPhase('fading');
            doneTimer = window.setTimeout(finishOnce, FADE_FALLBACK_MS + 20);
            return;
          }

          setTargetRect(rect);
          raf3 = window.requestAnimationFrame(() => {
            setPhase('shrinking');
            revealTimer = window.setTimeout(() => {
              setPhase('revealing');
            }, SHRINK_MS);
            doneTimer = window.setTimeout(finishOnce, SHRINK_MS + CLOSE_REVEAL_MS);
          });
        });
      };

      raf2 = window.requestAnimationFrame(waitForShelf);
    });

    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.cancelAnimationFrame(raf3);
      window.clearTimeout(revealTimer);
      window.clearTimeout(doneTimer);
      window.clearTimeout(fallbackTimer);
    };
  }, [reducedMotion, direction, book.id]);

  if (reducedMotion) {
    return (
      <div
        className={`book-open-overlay reduced${phase === 'revealing' ? ' revealing' : ''}`}
        style={{ '--reader-theme-bg': theme.bg } as CSSProperties}
        aria-hidden="true"
      />
    );
  }

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

  const activeRect = direction === 'open' ? payload.rect : targetRect;
  const clipValue = activeRect ? toInsetClip(activeRect, vw, vh) : undefined;

  const canvasStyle = (
    direction === 'open'
      ? { '--init-clip': clipValue }
      : clipValue
        ? { '--target-clip': clipValue }
        : undefined
  ) as CSSProperties | undefined;

  const ghostStyle: CSSProperties | undefined = activeRect
    ? {
        top: `${activeRect.top}px`,
        left: `${activeRect.left}px`,
        width: `${activeRect.width}px`,
        height: `${activeRect.height}px`,
      }
    : undefined;

  let overlayClass = 'book-open-overlay';
  if (direction === 'open') {
    if (phase === 'revealing') overlayClass = 'book-open-overlay expanding revealing';
    else if (phase === 'expanding') overlayClass = 'book-open-overlay expanding';
  } else {
    if (phase === 'fading') overlayClass = 'book-open-overlay closing fading';
    else if (phase === 'revealing') overlayClass = 'book-open-overlay closing shrinking revealing';
    else if (phase === 'shrinking') overlayClass = 'book-open-overlay closing shrinking';
    else overlayClass = 'book-open-overlay closing';
  }

  return (
    <div
      className={overlayClass}
      style={{ '--reader-theme-bg': theme.bg } as CSSProperties}
      aria-hidden="true"
    >
      <div className="book-open-dim" />
      <div className="book-open-canvas" style={canvasStyle} />
      {ghostStyle && (
        <div className="book-open-ghost" style={ghostStyle}>
          {book.cover ? (
            <img className="book-cover-img" src={book.cover} alt="" decoding="async" />
          ) : (
            <div className="book-cover-fallback" style={getCoverPlaceholderStyle(book.title)}>
              <span className="book-cover-frame" aria-hidden="true" />
              <div className="book-cover-title">{book.title}</div>
              {book.author && <div className="book-cover-author">{book.author}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
