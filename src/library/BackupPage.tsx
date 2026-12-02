import { useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  exportBackup,
  importBackup,
  parseAndPreviewBackup,
  type BackupPreview,
  type ImportBackupResult,
  type TableImportStats,
} from '../core/backup';

interface BackupPageProps {
  onBack: () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function renderTableResultRow(label: string, stats: TableImportStats) {
  if (stats.error) {
    return (
      <li key={label} className="backup-err-text">
        {label}：写入失败（已回滚该表）— {stats.error}
      </li>
    );
  }
  return (
    <li key={label}>
      {label}：新增 {stats.added} 条，更新 {stats.updated} 条，跳过 {stats.skipped} 条
    </li>
  );
}

export default function BackupPage({ onBack }: BackupPageProps) {
  const [includeTranslations, setIncludeTranslations] = useState(true);
  const [includeGlosses, setIncludeGlosses] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState('');

  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [restoreSettings, setRestoreSettings] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState('');
  const [importResult, setImportResult] = useState<ImportBackupResult | null>(null);

  async function onExport() {
    if (exporting) return;
    setExporting(true);
    setExportMsg('准备导出…');
    try {
      const res = await exportBackup({
        includeTranslations,
        includeGlosses,
        onProgress: setExportMsg,
      });

      const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
      if (isTauri) {
        const [{ save }, { writeTextFile }] = await Promise.all([
          import('@tauri-apps/plugin-dialog'),
          import('@tauri-apps/plugin-fs'),
        ]);
        const filePath = await save({
          defaultPath: res.filename,
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (!filePath) {
          setExportMsg('');
          return;
        }
        await writeTextFile(filePath, await res.blob.text());
      } else {
        const url = URL.createObjectURL(res.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }

      setExportMsg(
        `已导出 ${res.filename}（${formatSize(res.blob.size)}）：生词/已掌握 ${res.counts.vocab} 条、进度 ${res.counts.progress} 本、翻译缓存 ${res.counts.translations} 条、释义缓存 ${res.counts.glosses} 条。`,
      );
    } catch (err) {
      setExportMsg(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }

  async function onPickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setParsing(true);
    setParseError('');
    setPreview(null);
    setImportResult(null);
    setRestoreSettings(false);
    setImportProgress('');

    try {
      const p = await parseAndPreviewBackup(file);
      setPreview(p);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    } finally {
      setParsing(false);
    }
  }

  async function onConfirmImport() {
    if (!preview || importing) return;
    setImporting(true);
    setImportProgress('正在开始导入…');
    setImportResult(null);

    try {
      const res = await importBackup(preview.data, {
        restoreReaderSettings: restoreSettings,
        onProgress: setImportProgress,
      });
      setImportResult(res);
      setPreview(null);
      setImportProgress('');
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="shelf backup-page">
      <div className="vocab-topbar">
        <button type="button" className="btn" onClick={onBack}>
          ← 返回书架
        </button>
        <h1>备份与恢复</h1>
      </div>

      <p className="backup-intro">
        备份不含书籍本身，换设备后请重新导入同一本 EPUB；备份文件不包含 API Key。
      </p>

      {/* ---- 导出区 ---- */}
      <section className="backup-card">
        <h2>导出备份</h2>
        <div className="backup-options">
          <label className="backup-check">
            <input
              type="checkbox"
              checked={includeTranslations}
              disabled={exporting}
              onChange={(e) => setIncludeTranslations(e.target.checked)}
            />
            <span>包含翻译缓存（translations）</span>
          </label>
          <label className="backup-check">
            <input
              type="checkbox"
              checked={includeGlosses}
              disabled={exporting}
              onChange={(e) => setIncludeGlosses(e.target.checked)}
            />
            <span>包含生词释义缓存（glosses）</span>
          </label>
          <p className="backup-note">
            含已翻译的内容，换设备后不用重复花费 API 额度，文件会变大。
          </p>
        </div>

        <div className="backup-actions">
          <button
            type="button"
            className="btn primary"
            disabled={exporting}
            onClick={() => void onExport()}
          >
            {exporting ? '导出中…' : '导出备份文件'}
          </button>
        </div>

        {exportMsg && <p className="backup-msg">{exportMsg}</p>}
      </section>

      {/* ---- 导入区 ---- */}
      <section className="backup-card">
        <h2>导入恢复</h2>
        <div className="backup-actions">
          <label className={`btn${parsing || importing ? ' disabled' : ''}`}>
            {parsing ? '正在校验文件…' : '选择备份文件（JSON）'}
            <input
              type="file"
              accept=".json,application/json"
              hidden
              disabled={parsing || importing}
              onChange={(e) => void onPickFile(e)}
            />
          </label>
        </div>

        {parseError && <p className="backup-err-text">{parseError}</p>}

        {preview && (
          <div className="backup-preview">
            <div className="backup-preview-title">备份内容摘要（将与本机数据合并）</div>
            <ul className="backup-list">
              <li>
                生词 {preview.savedVocabCount} 个、已掌握 {preview.masteredCount} 个
              </li>
              <li>阅读进度 {preview.progressCount} 本</li>
              <li>翻译缓存 {preview.translationsCount} 条</li>
              <li>释义缓存 {preview.glossesCount} 条</li>
              {preview.discardedCount > 0 && (
                <li>已自动丢弃格式不合格的记录 {preview.discardedCount} 条</li>
              )}
            </ul>

            {preview.missingBooks.length > 0 && (
              <div className="backup-missing">
                <div>
                  其中 {preview.missingBooks.length}{' '}
                  本书当前设备上还没有，导入同一本 EPUB 后进度才会生效：
                </div>
                <ul className="backup-list">
                  {preview.missingBooks.map((b) => (
                    <li key={b.id}>{b.title}</li>
                  ))}
                </ul>
              </div>
            )}

            {preview.hasReaderSettings && (
              <label className="backup-check">
                <input
                  type="checkbox"
                  checked={restoreSettings}
                  disabled={importing}
                  onChange={(e) => setRestoreSettings(e.target.checked)}
                />
                <span>同时恢复外观设置（字体、字号、主题、英语水平等）</span>
              </label>
            )}

            <div className="backup-confirm-row">
              <button
                type="button"
                className="btn primary"
                disabled={importing}
                onClick={() => void onConfirmImport()}
              >
                {importing ? '导入中…' : '确认导入'}
              </button>
              <button
                type="button"
                className="btn"
                disabled={importing}
                onClick={() => setPreview(null)}
              >
                取消
              </button>
              <span className="backup-warn">
                导入会修改本机数据，建议先导出一份当前备份。
              </span>
            </div>

            {importProgress && <p className="backup-msg">{importProgress}</p>}
          </div>
        )}

        {importResult && (
          <div className="backup-result">
            <div className="backup-preview-title">导入完成</div>
            <ul className="backup-list">
              {renderTableResultRow('生词本（含已掌握）', importResult.vocab)}
              {renderTableResultRow('阅读进度', importResult.progress)}
              {renderTableResultRow('翻译缓存', importResult.translations)}
              {renderTableResultRow('释义缓存', importResult.glosses)}
              <li>校验阶段丢弃不合格记录：{importResult.discardedCount} 条</li>
              <li>
                外观设置：{importResult.readerSettingsApplied ? '已恢复并立即生效' : '未恢复'}
              </li>
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
