import { useEffect, useMemo, useState } from 'react';
import { db } from '../core/db';
import type { VocabEntry } from '../core/types';
import { invalidateAnnotations } from './useAnnotation';
import { listMastered, listVocab, setMastered, unsaveWord } from './vocabStore';

interface VocabBookProps {
  onBack: () => void;
}

type TabKey = 'saved' | 'mastered';

const PAGE_SIZE = 100;

function formatDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function escapeCsvField(raw: string): string {
  // 防 Excel / 表格公式注入：以 = + - @ 或制表符、回车开头时前置单引号
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function escapeAnkiHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t+/g, ' ')
    .replace(/\r?\n/g, '<br>');
}

function triggerDownload(content: string, mimeType: string, filename: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildCsvContent(items: VocabEntry[], bookTitles: Map<string, string>): string {
  const header = ['单词', '词性', '释义', '例句', '来源书名', '加入日期']
    .map(escapeCsvField)
    .join(',');
  const rows = items.map((item) => {
    const bookName = item.bookId ? (bookTitles.get(item.bookId) ?? '—') : '—';
    return [
      item.lemma ?? item.word,
      item.pos ?? '',
      item.definition,
      item.contextSentence ?? '',
      bookName,
      formatDate(item.addedAt),
    ]
      .map(escapeCsvField)
      .join(',');
  });
  return `\uFEFF${[header, ...rows].join('\r\n')}`;
}

function buildAnkiTsvContent(items: VocabEntry[]): string {
  return items
    .map((item) => {
      const front = (item.lemma ?? item.word).replace(/\t+/g, ' ').replace(/\r?\n/g, ' ');
      const posPart = item.pos ? `${escapeAnkiHtml(item.pos)} ` : '';
      const defPart = escapeAnkiHtml(item.definition);
      const sentPart = item.contextSentence ? escapeAnkiHtml(item.contextSentence) : '';
      const back = sentPart ? `${posPart}${defPart}<br>${sentPart}` : `${posPart}${defPart}`;
      return `${front}\t${back}`;
    })
    .join('\n');
}

function renderSentence(item: VocabEntry) {
  const sentence = item.contextSentence;
  if (!sentence) return null;

  const start = item.wordStartInSentence;
  const end = item.wordEndInSentence;
  const hasOffset =
    typeof start === 'number' &&
    typeof end === 'number' &&
    start >= 0 &&
    end > start &&
    end <= sentence.length;

  return (
    <div className="vocab-sentence">
      {hasOffset ? (
        <>
          {sentence.slice(0, start)}
          <mark className="vocab-hl">{sentence.slice(start, end)}</mark>
          {sentence.slice(end)}
        </>
      ) : (
        sentence
      )}
    </div>
  );
}

export default function VocabBook({ onBack }: VocabBookProps) {
  const [tab, setTab] = useState<TabKey>('saved');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [loading, setLoading] = useState(true);

  const [savedList, setSavedList] = useState<VocabEntry[]>([]);
  const [masteredList, setMasteredList] = useState<VocabEntry[]>([]);
  const [bookTitles, setBookTitles] = useState<Map<string, string>>(() => new Map());

  const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [saved, mastered, books] = await Promise.all([
        listVocab(),
        listMastered(),
        db.books.toArray(),
      ]);
      if (cancelled) return;
      setSavedList(saved);
      setMasteredList(mastered);
      setBookTitles(new Map(books.map((b) => [b.id, b.title])));
      setLoading(false);
    })();
    return () => {
      cancelled = true;
      // 离开生词本时清除已知词内存缓存，确保下次进入阅读器读取最新数据
      invalidateAnnotations();
    };
  }, []);

  const currentList = tab === 'saved' ? savedList : masteredList;

  const filteredList = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return currentList;
    return currentList.filter((item) => {
      const w = (item.lemma ?? item.word).toLowerCase();
      const def = item.definition.toLowerCase();
      return w.includes(q) || def.includes(q);
    });
  }, [currentList, query]);

  const displayedList = useMemo(
    () => filteredList.slice(0, visibleCount),
    [filteredList, visibleCount],
  );
  const remainingCount = filteredList.length - displayedList.length;

  function onSwitchTab(next: TabKey) {
    if (next === tab) return;
    setTab(next);
    setVisibleCount(PAGE_SIZE);
  }

  function onQueryChange(value: string) {
    setQuery(value);
    setVisibleCount(PAGE_SIZE);
  }

  function onSpeak(word: string) {
    if (!canSpeak) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(word);
    utterance.lang = 'en-US';
    window.speechSynthesis.speak(utterance);
  }

  async function onMarkMastered(item: VocabEntry) {
    const now = Date.now();
    await setMastered(item.word, true);
    invalidateAnnotations();

    const updated: VocabEntry = { ...item, mastered: true, updatedAt: now };
    setSavedList((prev) => prev.filter((x) => x.word !== item.word));
    setMasteredList((prev) => [updated, ...prev.filter((x) => x.word !== item.word)]);
  }

  async function onUnmaster(item: VocabEntry) {
    const now = Date.now();
    await setMastered(item.word, false);
    invalidateAnnotations();

    setMasteredList((prev) => prev.filter((x) => x.word !== item.word));
    if (item.saved === true) {
      const restored: VocabEntry = { ...item, mastered: false, updatedAt: now };
      setSavedList((prev) => {
        const next = [restored, ...prev.filter((x) => x.word !== item.word)];
        next.sort((a, b) => b.addedAt - a.addedAt);
        return next;
      });
    }
  }

  async function onUnsave(item: VocabEntry) {
    await unsaveWord(item.word);
    setSavedList((prev) => prev.filter((x) => x.word !== item.word));
  }

  function onExportCsv() {
    if (savedList.length === 0) return;
    const csv = buildCsvContent(savedList, bookTitles);
    triggerDownload(csv, 'text/csv;charset=utf-8', `vocab-${formatDate(Date.now())}.csv`);
  }

  function onExportAnki() {
    if (savedList.length === 0) return;
    const tsv = buildAnkiTsvContent(savedList);
    triggerDownload(
      tsv,
      'text/tab-separated-values;charset=utf-8',
      `vocab-anki-${formatDate(Date.now())}.tsv`,
    );
  }

  function handleBack() {
    invalidateAnnotations();
    onBack();
  }

  return (
    <div className="shelf vocab-page">
      <div className="vocab-topbar">
        <button type="button" className="btn" onClick={handleBack}>
          ← 返回书架
        </button>
        <h1>生词本</h1>
      </div>

      <div className="vocab-tabs">
        <button
          type="button"
          className={`vocab-tab${tab === 'saved' ? ' active' : ''}`}
          onClick={() => onSwitchTab('saved')}
        >
          我的生词（{savedList.length}）
        </button>
        <button
          type="button"
          className={`vocab-tab${tab === 'mastered' ? ' active' : ''}`}
          onClick={() => onSwitchTab('mastered')}
        >
          已掌握的词（{masteredList.length}）
        </button>
      </div>

      <div className="vocab-toolbar">
        <input
          type="search"
          className="vocab-search"
          placeholder="搜索单词或释义…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <span className="vocab-count">
          {query.trim()
            ? `匹配 ${filteredList.length} / ${currentList.length} 词`
            : `共 ${currentList.length} 词`}
        </span>
      </div>

      <div className="vocab-export-bar">
        <span className="vocab-export-label">导出我的生词（共 {savedList.length} 个）：</span>
        <div className="vocab-export-btns">
          <button
            type="button"
            className="btn"
            disabled={savedList.length === 0}
            onClick={onExportCsv}
          >
            导出 CSV
          </button>
          <button
            type="button"
            className="btn"
            disabled={savedList.length === 0}
            onClick={onExportAnki}
          >
            导出 Anki (TSV)
          </button>
        </div>
        <div className="vocab-hint">
          Anki 导入方法：在 Anki 中打开「文件 → 导入」，选择导出的 TSV 文件，字段分隔符选「制表符」并勾选「允许在字段中使用 HTML」。
        </div>
      </div>

      {tab === 'mastered' && (
        <p className="vocab-hint">已掌握的词不再在阅读时标注。</p>
      )}

      {loading && <p className="shelf-msg">加载中…</p>}

      {!loading && tab === 'saved' && savedList.length === 0 && (
        <p className="shelf-msg">在阅读时开启生词注释，点击生词并选择“加入生词本”。</p>
      )}

      {!loading && tab === 'mastered' && masteredList.length === 0 && (
        <p className="shelf-msg">暂无已掌握的词。</p>
      )}

      {!loading && currentList.length > 0 && filteredList.length === 0 && (
        <p className="shelf-msg">没有匹配的生词。</p>
      )}

      {displayedList.map((item) => {
        const displayWord = item.lemma ?? item.word;
        const bookName = item.bookId ? (bookTitles.get(item.bookId) ?? '—') : '—';

        return (
          <div key={item.word} className="vocab-card">
            <div className="vocab-card-head">
              <div className="vocab-word-row">
                <span className="vocab-word">{displayWord}</span>
                {item.pos && <span className="vocab-pos">{item.pos}</span>}
              </div>
              <div className="vocab-card-actions">
                {tab === 'saved' && canSpeak && (
                  <button
                    type="button"
                    className="btn vocab-btn"
                    onClick={() => onSpeak(displayWord)}
                  >
                    朗读
                  </button>
                )}
                {tab === 'saved' ? (
                  <>
                    <button
                      type="button"
                      className="btn vocab-btn"
                      onClick={() => void onMarkMastered(item)}
                    >
                      标为已掌握
                    </button>
                    <button
                      type="button"
                      className="btn vocab-btn"
                      onClick={() => void onUnsave(item)}
                    >
                      移出生词本
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn vocab-btn"
                    onClick={() => void onUnmaster(item)}
                  >
                    取消已掌握
                  </button>
                )}
              </div>
            </div>

            {item.definition && <div className="vocab-def">{item.definition}</div>}
            {tab === 'saved' && renderSentence(item)}

            <div className="vocab-meta">
              {tab === 'saved' ? (
                <>
                  <span>来源：{bookName}</span>
                  <span>加入：{formatDate(item.addedAt)}</span>
                </>
              ) : (
                <span>标记日期：{formatDate(item.updatedAt)}</span>
              )}
            </div>
          </div>
        );
      })}

      {remainingCount > 0 && (
        <div className="vocab-more">
          <button
            type="button"
            className="btn"
            onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
          >
            显示更多（剩余 {remainingCount} 条）
          </button>
        </div>
      )}
    </div>
  );
}
