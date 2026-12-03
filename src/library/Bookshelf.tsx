import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent, MouseEvent } from 'react';
import { deleteBook, importBookFile, listBooks } from '../core/library';
import type { Book } from '../core/types';
import { countSavedVocab } from '../vocab/vocabStore';
import { getMorandiStyle, type BookOpenRect } from './coverTheme';

interface Props {
  onOpen: (book: Book, rect?: BookOpenRect) => void;
  onOpenVocab: () => void;
  onOpenBackup: () => void;
}

export default function Bookshelf({ onOpen, onOpenVocab, onOpenBackup }: Props) {
  const [books, setBooks] = useState<Book[]>([]);
  const [vocabCount, setVocabCount] = useState<number>(0);
  const [msg, setMsg] = useState('');
  const [dragging, setDragging] = useState(false);
  const dragCounterRef = useRef(0);

  const refresh = useCallback(async () => {
    const [list, count] = await Promise.all([listBooks(), countSavedVocab()]);
    setBooks(list);
    setVocabCount(count);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const importFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      for (const file of files) {
        setMsg(`正在导入「${file.name}」…`);
        try {
          const t0 = performance.now();
          const r = await importBookFile(file);
          const ms = Math.round(performance.now() - t0);
          setMsg(
            r.alreadyExisted
              ? r.coverUpdated
                ? `「${r.book.title}」已在书架中，已更新封面`
                : `「${r.book.title}」已在书架中${r.book.cover ? '' : '（未提取到封面图）'}`
              : `已导入「${r.book.title}」（${ms} ms）`,
          );
        } catch (err) {
          console.error(err);
          setMsg(`「${file.name}」导入失败：${err instanceof Error ? err.message : '未知错误'}`);
        }
      }
      await refresh();
    },
    [refresh],
  );

  // 全局拖入 EPUB 导入监听（兼容普通浏览器与 Tauri dragDropEnabled: false）
  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean =>
      Array.from(e.dataTransfer?.types ?? []).includes('Files');

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) {
        setDragging(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounterRef.current = 0;
      setDragging(false);
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;
      const epubs = dropped.filter((f) => f.name.toLowerCase().endsWith('.epub'));
      if (epubs.length === 0) {
        setMsg('请拖入 .epub 格式的电子书文件');
        return;
      }
      void importFiles(epubs);
    };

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

  async function onPick(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 允许再次选择同一个文件
    await importFiles(files);
  }

  async function onDelete(e: MouseEvent<HTMLButtonElement>, book: Book) {
    e.stopPropagation();
    if (!window.confirm(`从书架删除「${book.title}」？阅读进度也会一并清除。`)) return;
    await deleteBook(book.id);
    await refresh();
  }

  const openingLockRef = useRef(false);

  function openBookFromCard(cardEl: HTMLElement, book: Book) {
    if (openingLockRef.current) return;
    openingLockRef.current = true;
    const coverEl = cardEl.querySelector<HTMLElement>('.book-cover-wrap');
    const r = coverEl?.getBoundingClientRect();
    const rect: BookOpenRect | undefined =
      r && r.width > 0 && r.height > 0
        ? { top: r.top, left: r.left, width: r.width, height: r.height }
        : undefined;
    onOpen(book, rect);
  }

  function onCardKeyDown(e: KeyboardEvent<HTMLDivElement>, book: Book) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openBookFromCard(e.currentTarget, book);
    }
  }

  return (
    <div className="shelf bookshelf-page">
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

      {books.length === 0 && <p className="shelf-msg">书架是空的，先导入或拖入一本 EPUB 吧。</p>}

      {books.length > 0 && (
        <div className="book-grid">
          {books.map((b) => (
            <div
              key={b.id}
              className="book-card"
              role="button"
              tabIndex={0}
              aria-label={`阅读 ${b.title}`}
              onClick={(e) => openBookFromCard(e.currentTarget, b)}
              onKeyDown={(e) => onCardKeyDown(e, b)}
            >
              <div className="book-cover-wrap">
                {b.cover ? (
                  <img className="book-cover-img" src={b.cover} alt={b.title} loading="lazy" />
                ) : (
                  <div className="book-cover-fallback" style={getMorandiStyle(b.id || b.title)}>
                    <span className="book-cover-rule" aria-hidden="true" />
                    <div className="book-cover-title">{b.title}</div>
                    {b.author && <div className="book-cover-author">{b.author}</div>}
                  </div>
                )}
                <button
                  type="button"
                  className="book-delete-btn"
                  title={`删除「${b.title}」`}
                  aria-label={`删除 ${b.title}`}
                  onClick={(e) => void onDelete(e, b)}
                >
                  ×
                </button>
              </div>
              <div className="book-info">
                <div className="book-title" title={b.title}>
                  {b.title}
                </div>
                <div className="book-meta">
                  {b.author ? `${b.author} · ` : ''}
                  {b.chapters.length} 章
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {dragging && (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-box">
            <div className="drop-overlay-title">松手导入 EPUB 电子书</div>
            <div className="drop-overlay-sub">支持同时拖入多个 .epub 文件，仅保存在本地</div>
          </div>
        </div>
      )}
    </div>
  );
}
