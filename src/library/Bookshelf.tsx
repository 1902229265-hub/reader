import { useCallback, useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { deleteBook, importBookFile, listBooks } from '../core/library';
import type { Book } from '../core/types';
import { countSavedVocab } from '../vocab/vocabStore';

interface Props {
  onOpen: (book: Book) => void;
  onOpenVocab: () => void;
  onOpenBackup: () => void;
}

export default function Bookshelf({ onOpen, onOpenVocab, onOpenBackup }: Props) {
  const [books, setBooks] = useState<Book[]>([]);
  const [vocabCount, setVocabCount] = useState<number>(0);
  const [msg, setMsg] = useState('');

  const refresh = useCallback(async () => {
    const [list, count] = await Promise.all([listBooks(), countSavedVocab()]);
    setBooks(list);
    setVocabCount(count);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function onPick(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 允许再次选择同一个文件
    for (const file of files) {
      setMsg(`正在导入「${file.name}」…`);
      try {
        const t0 = performance.now();
        const r = await importBookFile(file);
        const ms = Math.round(performance.now() - t0);
        setMsg(r.alreadyExisted ? `「${r.book.title}」已在书架中` : `已导入「${r.book.title}」（${ms} ms）`);
      } catch (err) {
        console.error(err);
        setMsg(`「${file.name}」导入失败：${err instanceof Error ? err.message : '未知错误'}`);
      }
    }
    await refresh();
  }

  async function onDelete(book: Book) {
    if (!window.confirm(`从书架删除「${book.title}」？阅读进度也会一并清除。`)) return;
    await deleteBook(book.id);
    await refresh();
  }

  return (
    <div className="shelf">
      <h1>我的书架</h1>
      <div className="shelf-actions">
        <label className="btn primary">
          导入书籍（EPUB）
          <input type="file" accept=".epub" multiple hidden onChange={onPick} />
        </label>
        <button type="button" className="btn" onClick={onOpenVocab}>
          生词本（{vocabCount}）
        </button>
        <button type="button" className="btn" onClick={onOpenBackup}>
          备份与恢复
        </button>
        <span className="shelf-msg">{msg}</span>
      </div>

      {books.length === 0 && <p className="shelf-msg">书架是空的，先导入一本 EPUB 吧。</p>}

      {books.map((b) => (
        <div key={b.id} className="book-card">
          <div className="book-info">
            <div className="book-title">{b.title}</div>
            <div className="book-meta">
              {b.author ? `${b.author} · ` : ''}
              {b.chapters.length} 个章节
            </div>
          </div>
          <button type="button" className="btn primary" onClick={() => onOpen(b)}>
            阅读
          </button>
          <button type="button" className="btn" onClick={() => void onDelete(b)}>
            删除
          </button>
        </div>
      ))}
    </div>
  );
}
