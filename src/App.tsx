import { useEffect, useState } from 'react';
import { requestPersistentStorage } from './core/db';
import type { Book } from './core/types';
import BackupPage from './library/BackupPage';
import Bookshelf from './library/Bookshelf';
import ContinuousReader from './reader/ContinuousReader';
import VocabBook from './vocab/VocabBook';

type AppView =
  | { name: 'shelf' }
  | { name: 'vocab' }
  | { name: 'backup' }
  | { name: 'reader'; book: Book };

export default function App() {
  const [view, setView] = useState<AppView>({ name: 'shelf' });

  useEffect(() => {
    void requestPersistentStorage();
  }, []);

  if (view.name === 'reader') {
    return (
      <ContinuousReader
        key={view.book.id}
        book={view.book}
        onClose={() => setView({ name: 'shelf' })}
      />
    );
  }

  if (view.name === 'vocab') {
    return <VocabBook onBack={() => setView({ name: 'shelf' })} />;
  }

  if (view.name === 'backup') {
    return <BackupPage onBack={() => setView({ name: 'shelf' })} />;
  }

  return (
    <Bookshelf
      onOpen={(book) => setView({ name: 'reader', book })}
      onOpenVocab={() => setView({ name: 'vocab' })}
      onOpenBackup={() => setView({ name: 'backup' })}
    />
  );
}
