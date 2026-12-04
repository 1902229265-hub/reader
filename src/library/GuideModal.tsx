import { useEffect } from 'react';

interface GuideModalProps {
  open: boolean;
  onClose: () => void;
}

export default function GuideModal({ open, onClose }: GuideModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="guide-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="guide-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-modal-title"
      >
        <div className="guide-header">
          <h2 id="guide-modal-title" className="guide-title">
            使用指南
          </h2>
          <button
            type="button"
            className="guide-close"
            aria-label="关闭使用指南"
            onClick={onClose}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="guide-body">
          <section className="guide-section">
            <h3>1. 导入与书架</h3>
            <p>
              支持点击「导入」选择或直接将 <code>.epub</code> 文件拖入窗口（支持一次导入多本）。点击封面进入阅读，悬停卡片右上角「…」可删除书籍。
            </p>
          </section>

          <section className="guide-section">
            <h3>2. 翻译服务与生词释义</h3>
            <p>
              在阅读器设置中可切换「Google 翻译」（无需密钥，非官方接口，可能随时失效）或「自定义 AI」（需配置密钥，支持智谱、硅基流动、DeepSeek 等）。当引擎为 Google 时，生词注释走 Google 单词释义（只发单词不发句子，无语境，质量低于自定义 AI）；需要语境释义请使用自定义 AI。
            </p>
            <p style={{ marginTop: 6 }}>
              关于各服务的特点、智谱仅桌面版可用（网页版跨域限制）、免费额度与隐私边界，请参阅项目 <code>README.md</code> 中的「翻译服务说明」一节。
            </p>
          </section>

          <section className="guide-section">
            <h3>3. 阅读、缓存与生词本</h3>
            <p>
              开启翻译时，当前阅读段落的文本会发送至所选服务商；译文会缓存在本地以减少重复请求，但切换模型、缓存未命中或失败重试时仍可能发起新请求。表格与代码块默认跳过翻译。向下滚动自动隐藏顶栏，鼠标移至顶部或按 <code>Esc</code> 可唤出；点击高亮生词可查看释义并加入生词本。
            </p>
          </section>

          <section className="guide-section">
            <h3>4. 快捷键与备份</h3>
            <dl className="guide-shortcuts">
              <div className="guide-shortcut-item">
                <dt><kbd>Esc</kbd></dt>
                <dd>关闭弹窗 / 面板，或唤出阅读顶栏</dd>
              </div>
              <div className="guide-shortcut-item">
                <dt><kbd>Tab</kbd> / <kbd>Enter</kbd></dt>
                <dd>书架键盘聚焦并打开书籍</dd>
              </div>
            </dl>
            <p className="guide-backup-note">
              在书架点击「备份与恢复」可导出 JSON 文件实现跨设备同步（导出时自动脱敏，不包含 API Key）。主动取消翻译会立即结束界面等待并在后台异步中止连接，但不保证远端服务商立即停止处理或不产生计费。
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
