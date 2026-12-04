import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Book } from '../core/types';
import { THEMES, useReaderSettings } from '../reader/useReaderSettings';
import { getCoverPlaceholderStyle, type BookOpenRect } from './coverTheme';

export interface BookOpenPayload {
  book: Book;
  rect: BookOpenRect;
}

interface Props {
  payload: BookOpenPayload;
  onCovered: () => void;
  onDone: () => void;
}

type Phase = 'init' | 'expanding' | 'revealing';

const EXPAND_MS = 240;
const HOLD_MS = 50;
const CLEANUP_MS = 450;
const REDUCED_CLEANUP_MS = 120;

export default function BookOpenTransition({ payload, onCovered, onDone }: Props) {
  const [reducedMotion] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const [phase, setPhase] = useState<Phase>('init');

  // 稳定回调引用，避免外部重渲染重置定时器
  const onCoveredRef = useRef(onCovered);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onCoveredRef.current = onCovered;
    onDoneRef.current = onDone;
  }, [onCovered, onDone]);

  // 同步读取当前保存的阅读器主题背景色，确保夜间/护眼模式绝不闪白
  const theme = THEMES[useReaderSettings.getState().theme];
  const { book, rect } = payload;

  useEffect(() => {
    let raf1 = 0;
    let raf2 = 0;

    if (reducedMotion) {
      onCoveredRef.current();
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setPhase('revealing');
        });
      });
      const doneTimer = window.setTimeout(() => {
        onDoneRef.current();
      }, REDUCED_CLEANUP_MS);

      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
        window.clearTimeout(doneTimer);
      };
    }

    // 双 requestAnimationFrame 确保初始裁切帧稳定绘制后再开始展开
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        setPhase('expanding');
      });
    });

    // 阶段二（240ms）：画布已铺满视口，静默切换到阅读页
    const coverTimer = window.setTimeout(() => {
      onCoveredRef.current();
    }, EXPAND_MS);

    // 停留 50ms 让阅读页完成挂载与 openAt 定位，随后 140ms 平滑淡出画布
    const revealTimer = window.setTimeout(() => {
      setPhase('revealing');
    }, EXPAND_MS + HOLD_MS);

    // 450ms 安全兜底彻底清理，防止任何情况下残留遮挡
    const doneTimer = window.setTimeout(() => {
      onDoneRef.current();
    }, CLEANUP_MS);

    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.clearTimeout(coverTimer);
      window.clearTimeout(revealTimer);
      window.clearTimeout(doneTimer);
    };
  }, [reducedMotion]);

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

  const insetTop = Math.max(0, rect.top);
  const insetLeft = Math.max(0, rect.left);
  const insetRight = Math.max(0, vw - (rect.left + rect.width));
  const insetBottom = Math.max(0, vh - (rect.top + rect.height));
  const initClip = `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px round 10px)`;

  const canvasStyle = {
    '--init-clip': initClip,
  } as CSSProperties;

  const ghostStyle: CSSProperties = {
    top: `${rect.top}px`,
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  };

  const overlayClass =
    phase === 'revealing'
      ? 'book-open-overlay expanding revealing'
      : phase === 'expanding'
        ? 'book-open-overlay expanding'
        : 'book-open-overlay';

  return (
    <div
      className={overlayClass}
      style={{ '--reader-theme-bg': theme.bg } as CSSProperties}
      aria-hidden="true"
    >
      <div className="book-open-dim" />
      <div className="book-open-canvas" style={canvasStyle} />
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
    </div>
  );
}
