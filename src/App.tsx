import { useCallback, useEffect, useRef, useState } from 'react';
import { requestPersistentStorage } from './core/db';
import { recoverStalePdfImports } from './core/library';
import type { Book } from './core/types';
import BackupPage from './library/BackupPage';
import BookOpenTransition, { type BookTransitionPayload } from './library/BookOpenTransition';
import Bookshelf from './library/Bookshelf';
import type { BookOpenRect } from './library/coverTheme';
import ContinuousReader from './reader/ContinuousReader';
import VocabBook from './vocab/VocabBook';

type AppView =
  | { name: 'shelf' }
  | { name: 'vocab' }
  | { name: 'backup' }
  | { name: 'reader'; book: Book };

export default function App() {
  const [view, setView] = useState<AppView>({ name: 'shelf' });
  const [transition, setTransition] = useState<BookTransitionPayload | null>(null);
  const transitionLockRef = useRef(false);
  const transitionRef = useRef<BookTransitionPayload | null>(null);

  useEffect(() => {
    void requestPersistentStorage();
    void recoverStalePdfImports()
      .then((res) => {
        console.info('[pdf-recovery] 启动恢复检查完成：', res);
      })
      .catch((err) => {
        console.error('[pdf-recovery] 启动恢复检查失败：', err);
      });
  }, []);

  const handleOpenBook = useCallback((book: Book, rect?: BookOpenRect) => {
    if (transitionLockRef.current) return;
    if (rect && rect.width > 0 && rect.height > 0) {
      transitionLockRef.current = true;
      const payload: BookTransitionPayload = { direction: 'open', book, rect };
      transitionRef.current = payload;
      // 阶段一（0ms–240ms）：先保持书架页显示，等待画布铺满视口后再切换阅读页
      setTransition(payload);
      return;
    }
    setView({ name: 'reader', book });
  }, []);

  const handleCloseBook = useCallback((book: Book): boolean => {
    if (transitionLockRef.current) return false;
    transitionLockRef.current = true;
    const payload: BookTransitionPayload = { direction: 'close', book };
    transitionRef.current = payload;
    setTransition(payload);
    return true;
  }, []);

  const handleTransitionCovered = useCallback(() => {
    const current = transitionRef.current;
    if (!current) return;
    if (current.direction === 'open') {
      setView({ name: 'reader', book: current.book });
    } else {
      setView({ name: 'shelf' });
    }
  }, []);

  const handleTransitionDone = useCallback(() => {
    transitionLockRef.current = false;
    transitionRef.current = null;
    setTransition(null);
  }, []);

  return (
    <>
      {view.name === 'reader' && (
        <ContinuousReader
          key={view.book.id}
          book={view.book}
          onClose={() => handleCloseBook(view.book)}
        />
      )}

      {view.name === 'vocab' && <VocabBook onBack={() => setView({ name: 'shelf' })} />}

      {view.name === 'backup' && <BackupPage onBack={() => setView({ name: 'shelf' })} />}

      {view.name === 'shelf' && (
        <Bookshelf
          onOpen={handleOpenBook}
          onOpenVocab={() => {
            if (!transitionLockRef.current) setView({ name: 'vocab' });
          }}
          onOpenBackup={() => {
            if (!transitionLockRef.current) setView({ name: 'backup' });
          }}
        />
      )}

      {transition && (
        <BookOpenTransition
          key={`${transition.direction}:${transition.book.id}`}
          payload={transition}
          onCovered={handleTransitionCovered}
          onDone={handleTransitionDone}
        />
      )}
    </>
  );
}
