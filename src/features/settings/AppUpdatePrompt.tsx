import { isMobile } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import {
  appUpdateKey,
  dismissAppUpdate,
  formatAssetSize,
  openAppUpdateDialog,
  useAppUpdate,
  useAppUpdateDialog,
  useAppUpdatePromptVisible,
} from "../../shared/model/appUpdater";
import { useStore } from "../../shared/model/store";
import { IClose, Logo } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import "./update-about.css";

function extractUpdateSummary(notes?: string): string {
  if (!notes) return "";
  for (const raw of notes.split(/\r\n?|\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+•]|\d{1,9}[.)])\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`+([^`]+)`+/g, "$1")
      .replace(/(\*\*|__)([^\n]+?)\1/g, "$2")
      .replace(/(\*|_)([^\n]+?)\1/g, "$2")
      .replace(/\\([\\`*_![\]])/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) return cleaned;
  }
  return "";
}

export default function AppUpdatePrompt({ suppressed = false }: { suppressed?: boolean }) {
  useLocale();
  const { toast, updateEnabled } = useStore();
  const info = useAppUpdate();
  const visible = useAppUpdatePromptVisible();
  const dialogOpen = useAppUpdateDialog() !== null;

  if (suppressed || !updateEnabled || !visible || !info || dialogOpen) return null;

  const currentInfo = info;
  const summary = extractUpdateSummary(currentInfo.notes) || tr("发现新版本，点击查看更新内容");
  const sizeLabel = formatAssetSize(currentInfo.asset?.size);

  function handleDismiss() {
    dismissAppUpdate(appUpdateKey(currentInfo));
    toast(tr("本版本不再显示更新提醒，可在设置中随时更新"), "info");
  }

  function handleView() {
    openAppUpdateDialog(currentInfo);
  }

  if (isMobile) {
    return (
      <div className="hg-upd-prompt-mobile-wrap">
        <aside className="hg-upd-prompt hg-upd-prompt-mobile" role="region" aria-label={tr("应用更新提醒")}>
          <div className="hg-upd-prompt-top">
            <div className="hg-upd-prompt-logo">
              <Logo size={26} />
            </div>
            <div className="hg-upd-prompt-copy">
              <div className="hg-upd-prompt-title-row">
                <div className="hg-upd-prompt-title hg-upd-tnum">{tr("发现新版本 v{0}", currentInfo.latest)}</div>
                {sizeLabel && <span className="hg-upd-prompt-size hg-upd-tnum">{sizeLabel}</span>}
              </div>
              <p className="hg-upd-prompt-summary">{summary}</p>
            </div>
          </div>
          <div className="hg-upd-prompt-mob-foot">
            {currentInfo.published_at && (
              <span className="hg-upd-prompt-mob-meta hg-upd-tnum">{currentInfo.published_at.slice(0, 10)}</span>
            )}
            <Button variant="secondary" className="hg-upd-prompt-btn hg-upd-prompt-btn-mobile" onClick={handleDismiss}>
              {tr("忽略")}
            </Button>
            <Button variant="primary" className="hg-upd-prompt-btn hg-upd-prompt-btn-mobile" onClick={handleView}>
              {tr("查看")}
            </Button>
          </div>
        </aside>
      </div>
    );
  }

  return (
    <aside className="hg-upd-prompt hg-upd-prompt-desktop" role="region" aria-label={tr("应用更新提醒")}>
      <div className="hg-upd-prompt-top">
        <div className="hg-upd-prompt-logo">
          <Logo size={28} />
        </div>
        <div className="hg-upd-prompt-copy">
          <div className="hg-upd-prompt-title-row">
            <div className="hg-upd-prompt-title hg-upd-tnum">HGhubX v{currentInfo.latest}</div>
            {sizeLabel && <span className="hg-upd-prompt-size hg-upd-tnum">{sizeLabel}</span>}
          </div>
          <p className="hg-upd-prompt-summary">{summary}</p>
        </div>
        <button
          type="button"
          className="hg-upd-prompt-close"
          aria-label={tr("忽略此版本更新提醒")}
          onClick={handleDismiss}
        >
          <IClose size={14} />
        </button>
      </div>
      <div className="hg-upd-prompt-actions">
        <Button variant="primary" className="hg-upd-prompt-btn" onClick={handleView}>
          {tr("立即查看")}
        </Button>
        <Button variant="secondary" className="hg-upd-prompt-btn" onClick={handleDismiss}>
          {tr("此版忽略")}
        </Button>
      </div>
    </aside>
  );
}
