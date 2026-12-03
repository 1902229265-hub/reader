import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { db } from '../core/db';
import type { AnnotatedWordInfo } from './htmlAnnotate';
import { invalidateAnnotations } from './useAnnotation';
import { addWord, setMastered } from './vocabStore';

export interface ActiveWordCard {
  word: AnnotatedWordInfo;
  rect: { left: number; top: number; bottom: number; width: number };
}

let activeCard: ActiveWordCard | null = null;
const cardListeners = new Set<() => void>();

function notifyCard(): void {
  for (const fn of cardListeners) {
    fn();
  }
}

export function openWordCard(word: AnnotatedWordInfo, rect: DOMRect): void {
  activeCard = {
    word,
    rect: {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
    },
  };
  notifyCard();
}

export function closeWordCard(): void {
  if (activeCard === null) return;
  activeCard = null;
  notifyCard();
}

function subscribeCard(listener: () => void): () => void {
  cardListeners.add(listener);
  return () => {
    cardListeners.delete(listener);
  };
}

function getCardSnapshot(): ActiveWordCard | null {
  return activeCard;
}

export function useWordCardOpen(): boolean {
  return useSyncExternalStore(subscribeCard, () => activeCard !== null);
}

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const UNDO_TOAST_MS = 5000;

interface WordCardProps {
  bookId: string;
}

export default function WordCard({ bookId }: WordCardProps) {
  const card = useSyncExternalStore(subscribeCard, getCardSnapshot);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const [posStyle, setPosStyle] = useState<CSSProperties | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [undoLemma, setUndoLemma] = useState<string | null>(null);
  const toastTimerRef = useRef<number | undefined>(undefined);

  const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;

  // 打开卡片时检查该词是否已加入生词本
  useEffect(() => {
    if (!card) return;
    let cancelled = false;
    setSaved(false);
    setSaving(false);
    void db.vocab.get(card.word.lemma).then((entry) => {
      if (!cancelled) {
        setSaved(entry?.saved === true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [card]);

  // 电脑端：按被点击词的位置动态定位（优先下方，空间不够则翻到上方，不超出视口）
  useLayoutEffect(() => {
    if (!card) return;
    const el = cardRef.current;
    if (!el) return;

    if (window.innerWidth <= 700) {
      setPosStyle(undefined);
      return;
    }

    const margin = 12;
    const gap = 8;
    const width = el.offsetWidth;
    const height = el.offsetHeight;

    let top = card.rect.bottom + gap;
    if (top + height > window.innerHeight - margin) {
      const aboveTop = card.rect.top - height - gap;
      top = aboveTop >= margin ? aboveTop : Math.max(margin, window.innerHeight - height - margin);
    }

    const idealLeft = card.rect.left + card.rect.width / 2 - width / 2;
    const left = Math.max(margin, Math.min(idealLeft, window.innerWidth - width - margin));

    setPosStyle({ top, left });
  }, [card]);

  // Esc 关闭 + 仅响应用户主动滚动（wheel / touchmove / 键盘滚动键），不响应程序改 scrollTop
  useEffect(() => {
    if (!card) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWordCard();
        return;
      }
      if (SCROLL_KEYS.has(e.key)) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (e.key === ' ' && (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA')) {
          return;
        }
        closeWordCard();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (cardRef.current?.contains(e.target as Node)) return;
      closeWordCard();
    };

    const onTouchMove = (e: TouchEvent) => {
      if (cardRef.current?.contains(e.target as Node)) return;
      closeWordCard();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchmove', onTouchMove);
    };
  }, [card]);

  useEffect(() => {
    return () => {
      window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  async function onAddWord() {
    if (!card || saved || saving) return;
    setSaving(true);
    try {
      await addWord({
        lemma: card.word.lemma,
        pos: card.word.pos || undefined,
        definition: card.word.meaning,
        contextSentence: card.word.sentence,
        wordStartInSentence: card.word.wordStartInSentence,
        wordEndInSentence: card.word.wordEndInSentence,
        bookId,
      });
      // 加入后保持卡片打开，按钮切换为「已加入」
      setSaved(true);
    } finally {
      setSaving(false);
    }
  }

  async function onMarkMastered() {
    if (!card) return;
    const lemma = card.word.lemma;
    await setMastered(lemma, true);
    closeWordCard();

    // 柔和消退当前正文中该生词的注释（220ms），随后无缝替换为最新标注 HTML
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(lemma)
        : lemma.replace(/["\\]/g, '\\$&');
    const nodes = document.querySelectorAll<HTMLElement>(
      `.reader-scroll ruby.vocab-ruby[data-lemma="${escaped}"]`,
    );

    if (!reducedMotion && nodes.length > 0) {
      for (const el of nodes) {
        el.classList.add('vocab-mastering');
      }
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 220);
      });
    }

    invalidateAnnotations();

    setUndoLemma(lemma);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setUndoLemma(null);
    }, UNDO_TOAST_MS);
  }

  async function onUndoMastered() {
    if (!undoLemma) return;
    const lemma = undoLemma;
    window.clearTimeout(toastTimerRef.current);
    setUndoLemma(null);
    await setMastered(lemma, false);
    invalidateAnnotations();
  }

  function onSpeak() {
    if (!card || !canSpeak) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(card.word.surface);
    utterance.lang = 'en-US';
    window.speechSynthesis.speak(utterance);
  }

  const word = card?.word;
  const hasExactOffset =
    word !== undefined &&
    word.wordStartInSentence >= 0 &&
    word.wordEndInSentence > word.wordStartInSentence &&
    word.wordEndInSentence <= word.sentence.length;

  return (
    <>
      {card && word && (
        <>
          <div className="word-card-backdrop" onClick={closeWordCard} />
          <div
            ref={cardRef}
            className="word-card"
            style={posStyle}
            role="dialog"
            aria-label={`单词释义：${word.surface}`}
          >
            <div className="word-card-head">
              <div className="word-card-title">
                <span className="word-card-surface">{word.surface}</span>
                {word.lemma !== word.surface.toLowerCase() && (
                  <span className="word-card-lemma">{word.lemma}</span>
                )}
                {word.pos && <span className="word-card-pos">{word.pos}</span>}
              </div>
              <button
                type="button"
                className="word-card-close"
                onClick={closeWordCard}
                aria-label="关闭"
              >
                ×
              </button>
            </div>

            <div className="word-card-meaning">{word.meaning}</div>

            {word.sentence && (
              <div className="word-card-sentence">
                {hasExactOffset ? (
                  <>
                    {word.sentence.slice(0, word.wordStartInSentence)}
                    <mark className="word-card-hl">
                      {word.sentence.slice(word.wordStartInSentence, word.wordEndInSentence)}
                    </mark>
                    {word.sentence.slice(word.wordEndInSentence)}
                  </>
                ) : (
                  word.sentence
                )}
              </div>
            )}

            <div className="word-card-actions">
              <button
                type="button"
                className={`word-card-btn${saved ? ' done' : ''}`}
                disabled={saved || saving}
                onClick={() => void onAddWord()}
              >
                {saved ? '已加入' : '加入生词本'}
              </button>
              <button
                type="button"
                className="word-card-btn"
                onClick={() => void onMarkMastered()}
              >
                已掌握
              </button>
              {canSpeak && (
                <button
                  type="button"
                  className="word-card-btn"
                  onClick={onSpeak}
                  aria-label="朗读单词"
                >
                  朗读
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {undoLemma && (
        <div className="vocab-toast" role="status" aria-live="polite">
          <span>已标记为已掌握</span>
          <button
            type="button"
            className="vocab-toast-undo"
            onClick={() => void onUndoMastered()}
          >
            撤销
          </button>
        </div>
      )}
    </>
  );
}
