import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore } from "../../shared/model/store";
import { IClose, IMinus, IRestore, ISquare } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

const appWindow = () => getCurrentWindow();

/**
 * 门牌页（尚未导入视频源的引导页）用的窗口标题栏。
 *
 * 主界面走 DesktopShell（DesktopTitleBar）自带最小化 / 最大化 / 关闭，
 * 但引导页在 App 之外渲染，窗口又是 decorations:false，
 * 没有这条标题栏时既不能拖动也不能关窗口。
 */
export default function GateTitleBar() {
  const { platform } = useStore();
  const [maxed, setMaxed] = useState(false);

  useEffect(() => {
    let disposed = false;
    let un: (() => void) | undefined;
    const sync = () => {
      if (disposed) return;
      appWindow().isMaximized().then((v) => { if (!disposed) setMaxed(v); }).catch(() => {});
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => { if (disposed) { try { f(); } catch { /* ignore */ } } else un = f; })
      .catch(() => {});
    return () => { disposed = true; try { un?.(); } catch { /* ignore */ } };
  }, []);

  return (
    <header className="win-titlebar shrink-0" data-tauri-drag-region
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) appWindow().toggleMaximize().catch(() => {}); }}>
      {/* 品牌与「设置」由引导页自己的表头承担，这里只留拖动区，避免重复两行 HGhubX */}
      <div className="win-drag-region" data-tauri-drag-region />
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <button type="button" aria-label={tr("最小化")} onClick={() => appWindow().minimize().catch(() => {})}>
            <IMinus size={15} strokeWidth={1.5} />
          </button>
          <button type="button" aria-label={maxed ? tr("还原") : tr("最大化")} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
            {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
          </button>
          <button type="button" className="win-close" aria-label={tr("关闭")} onClick={() => appWindow().close().catch(() => {})}>
            <IClose size={16} strokeWidth={1.5} />
          </button>
        </div>
      )}
    </header>
  );
}