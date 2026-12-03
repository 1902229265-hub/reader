import { useCallback, useEffect, useRef, useState } from 'react';
import { requestPersistentStorage } from './core/db';
import type { Book } from './core/types';
import BackupPage from './library/BackupPage';
import BookOpenTransition, { type BookOpenPayload } from './library/BookOpenTransition';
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
  const [opening, setOpening] = useState<BookOpenPayload | null>(null);
  const openingRef = useRef(false);
  const openingBookRef = useRef<Book | null>(null);

  useEffect(() => {
    void requestPersistentStorage();
  }, []);

  const handleOpenBook = useCallback((book: Book, rect?: BookOpenRect) => {
    if (openingRef.current) return;
    if (rect && rect.width > 0 && rect.height > 0) {
      openingRef.current = true;
      openingBookRef.current = book;
      // 阶段一（0ms–240ms）：先保持书架页显示，等待画布铺满视口后再切换阅读页
      setOpening({ book, rect });
      return;
    }
    setView({ name: 'reader', book });
  }, []);

  const handleTransitionCovered = useCallback(() => {
    const book = openingBookRef.current;
    if (book) {
      setView({ name: 'reader', book });
    }
  }, []);

  const handleTransitionDone = useCallback(() => {
    openingRef.current = false;
    openingBookRef.current = null;
    setOpening(null);
  }, []);

  return (
    <>
      {view.name === 'reader' && (
        <ContinuousReader
          key={view.book.id}
          book={view.book}
          onClose={() => {
            openingRef.current = false;
            setOpening(null);
            setView({ name: 'shelf' });
          }}
        />
      )}

      {view.name === 'vocab' && <VocabBook onBack={() => setView({ name: 'shelf' })} />}

      {view.name === 'backup' && <BackupPage onBack={() => setView({ name: 'shelf' })} />}

      {view.name === 'shelf' && (
        <Bookshelf
          onOpen={handleOpenBook}
          onOpenVocab={() => setView({ name: 'vocab' })}
          onOpenBackup={() => setView({ name: 'backup' })}
        />
      )}

      {opening && (
        <BookOpenTransition
          payload={opening}
          onCovered={handleTransitionCovered}
          onDone={handleTransitionDone}
        />
      )}
    </>
  );
}
