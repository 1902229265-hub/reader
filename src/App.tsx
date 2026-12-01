import { useEffect, useState } from 'react';
import { requestPersistentStorage } from './core/db';
import type { Book } from './core/types';
import Bookshelf from './library/Bookshelf';
import ContinuousReader from './reader/ContinuousReader';

export default function App() {
  const [current, setCurrent] = useState<Book | null>(null);

  useEffect(() => {
    void requestPersistentStorage();
  }, []);

  return current ? (
    <ContinuousReader key={current.id} book={current} onClose={() => setCurrent(null)} />
  ) : (
    <Bookshelf onOpen={setCurrent} />
  );
}
