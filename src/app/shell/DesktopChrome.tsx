import { Button } from "../../shared/ui/ios/controls";
import { useEffect, useId, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore, type Tab } from "../../shared/model/store";
import { APP_VERSION, api } from "../../shared/api/api";
import { Avatar } from "../../shared/ui/ui";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import AppUpdateDot from "../../shared/ui/AppUpdateDot";
import {
  IClose, IDownload, IGrid, IGridF, IHome, IHomeF, IMinus, IMoon, IPlayF, IRestore, IScan, ISearch, ISettings, ISidebar,
  ISquare, ISun, ITrophy, IUser, IUserF, Logo,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { useSyncExternalStore } from "react";
import { runningDownloadCount, subscribeDownloadTasks } from "../../shared/lib/localDownload";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";

const appWindow = () => getCurrentWindow();

export function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTheme, setTab, platform, theater, setTheater, capabilities, closeToTray } = useStore();
  const [maxed, setMaxed] = useState(false);
  /* macOS 原生全屏：红绿灯被系统隐藏，标题栏左侧 84px 让位要收回（见 index.css） */
  const [nativeFs, setNativeFs] = useState(false);

  useEffect(() => {
    let disposed = false;
    let un: (() => void) | undefined;
    const sync = () => {
      if (disposed) return;
      appWindow().isMaximized().then((v) => { if (!disposed) setMaxed(v); }).catch(() => {});
      appWindow().isFullscreen().then((v) => { if (!disposed) setNativeFs(v); }).catch(() => {});
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => { if (disposed) { try { f(); } catch { /* ignore */ } } else un = f; }).catch(() => {});
    return () => { disposed = true; try { un?.(); } catch { /* ignore */ } };
  }, []);

  return (
    <header className={`win-titlebar ${nativeFs ? "is-native-fs" : ""}`} data-tauri-drag-region
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) appWindow().toggleMaximize().catch(() => {}); }}>
      <div className="win-wordmark" data-tauri-drag-region>
        <Logo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span>X</span>
      </div>
      <Button className="win-caption-tool" aria-label={collapsed || theater ? tr("展开侧栏") : tr("收起侧栏")}
        onClick={() => { if (theater) { setTheater(false); if (collapsed) onToggle(); } else onToggle(); }}>
        <ISidebar size={17} strokeWidth={1.7} />
      </Button>
      <div className="win-drag-region" data-tauri-drag-region />
      <Button className="win-caption-tool" aria-label={tr("切换外观")} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
        {theme === "dark" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} />}
      </Button>
      {capabilities.search && theater && (
        <Button className="win-caption-tool" aria-label={tr("搜索")} onClick={() => setTab("search")}>
          <ISearch size={17} strokeWidth={1.7} />
        </Button>
      )}
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <Button aria-label={tr("最小化")} onClick={() => appWindow().minimize().catch(() => {})}><IMinus size={15} strokeWidth={1.5} /></Button>
          <Button aria-label={maxed ? tr("还原") : tr("最大化")} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
            {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
          </Button>
          <Button className="win-close" aria-label={closeToTray ? tr("关闭（隐藏到托盘）") : tr("关闭")}
            onClick={() => { if (closeToTray) void api.trayHide().catch(() => appWindow().close().catch(() => {})); else appWindow().close().catch(() => {}); }}>
            <IClose size={16} strokeWidth={1.5} />
          </Button>
        </div>
      )}
    </header>
  );
}

export function DesktopRail({ collapsed, onOpenSourceSwitcher }: { collapsed: boolean; onOpenSourceSwitcher?: () => void }) {
  const updateDescription = useId();
  const { tab, setTab, user, setLoginOpen, openRootPage, platform, stack, capabilities, activeSource } = useStore();
  const runningDownloads = useSyncExternalStore(subscribeDownloadTasks, runningDownloadCount, runningDownloadCount);
  const homeLongPress = useLongPress({
    enabled: Boolean(onOpenSourceSwitcher),
    onLongPress: () => onOpenSourceSwitcher?.(),
    allowContextMenu: true,
    allowKeyboardMenu: true,
  });
  /* 从侧栏进入的栈页（排行榜 / 设置）接管高亮，否则「我的」会一直亮着，看起来不像独立页面 */
  const root = stack[0];
  const railPage: "ranks" | "settings" | "downloads" | "playurl" | "parse" | null =
    root?.kind === "settings" ? "settings" : root?.kind === "ranks" ? "ranks" : root?.kind === "downloads" ? "downloads" : root?.kind === "playurl" ? "playurl" : root?.kind === "parse" ? "parse" : null;
  const onTab = (key: Tab | "search") => !stack.length && tab === key;
  const onOriginTab = (key: Tab | "search") => stack.length > 0 && railPage === null && tab === key;
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const items: { key: Tab; label: string; Icon: typeof IHome; Filled: typeof IHomeF }[] = [
    ...(capabilities.home ? [{ key: "home" as const, label: tr("首页"), Icon: IHome, Filled: IHomeF }] : []),
    ...(canCategory ? [{ key: "category" as const, label: tr("分类"), Icon: IGrid, Filled: IGridF }] : []),
    { key: "profile", label: tr("我的"), Icon: IUser, Filled: IUserF },
  ];
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label={tr("主导航")}>
      <div className="win-sidebar-inner">
        <ActiveSourcePill variant="sidebar" collapsed={collapsed} onClick={onOpenSourceSwitcher} />
        {capabilities.search && (
          <Button className={`win-search-launch ${onTab("search") ? "is-selected" : onOriginTab("search") ? "is-ancestor" : ""}`}
            onClick={() => setTab("search")} aria-label={tr("搜索")}>
            <span className="win-nav-symbol"><ISearch size={18} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">{tr("搜索")}</span>
            <kbd className="win-nav-key">/</kbd>
          </Button>
        )}
        <div className="win-nav-items">
          {items.map(({ key, label, Icon, Filled }) => {
            const selected = onTab(key);
            const ancestor = onOriginTab(key);
            const isHome = key === "home";
            return (
              <Button key={key} aria-label={label} aria-current={selected ? "page" : undefined}
                title={isHome && onOpenSourceSwitcher ? tr("首页（长按或右键切换视频源）") : undefined}
                aria-keyshortcuts={isHome && onOpenSourceSwitcher ? "Shift+F10" : undefined}
                className={`win-nav-item ${selected ? "is-selected" : ancestor ? "is-ancestor" : ""}`}
                {...(isHome ? homeLongPress.bind : {})}
                onClick={(event) => {
                  if (isHome && homeLongPress.consumeSuppressedClick(event)) return;
                  if (selected && key === "home") {
                    window.dispatchEvent(new Event("hg:home-refresh"));
                    return;
                  }
                  setTab(key);
                }}>
                <span className="win-nav-symbol">{selected || ancestor ? <Filled size={20} /> : <Icon size={20} strokeWidth={1.7} />}</span>
                <span className="win-nav-copy">{label}</span>
              </Button>
            );
          })}
          {capabilities.catalog.rankings && (
            <Button aria-label={tr("排行榜")} className={`win-nav-item ${railPage === "ranks" ? "is-selected" : ""}`}
              aria-current={railPage === "ranks" ? "page" : undefined}
              onClick={() => { if (railPage !== "ranks" || stack.length > 1) openRootPage({ kind: "ranks" }); }}>
              <span className="win-nav-symbol"><ITrophy size={21} strokeWidth={1.7} /></span>
              <span className="win-nav-copy">{tr("排行榜")}</span>
            </Button>
          )}
          <Button aria-label={tr("下载")} className={`win-nav-item ${railPage === "downloads" ? "is-selected" : ""}`}
            aria-current={railPage === "downloads" ? "page" : undefined}
            onClick={() => { if (railPage !== "downloads" || stack.length > 1) openRootPage({ kind: "downloads" }); }}>
            <span className="win-nav-symbol relative">
              <IDownload size={21} strokeWidth={1.7} />
              {runningDownloads > 0 && <span className="win-nav-badge" aria-hidden="true">{runningDownloads > 99 ? "99+" : runningDownloads}</span>}
            </span>
            <span className="win-nav-copy">{tr("下载")}</span>
          </Button>
          <Button aria-label={tr("播放")} className={`win-nav-item ${railPage === "playurl" ? "is-selected" : ""}`}
            aria-current={railPage === "playurl" ? "page" : undefined}
            onClick={() => { if (railPage !== "playurl" || stack.length > 1) openRootPage({ kind: "playurl" }); }}>
            <span className="win-nav-symbol"><IPlayF size={21} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">{tr("播放")}</span>
          </Button>
          <Button aria-label={tr("解析")} className={`win-nav-item ${railPage === "parse" ? "is-selected" : ""}`}
            aria-current={railPage === "parse" ? "page" : undefined}
            onClick={() => { if (railPage !== "parse" || stack.length > 1) openRootPage({ kind: "parse" }); }}>
            <span className="win-nav-symbol"><IScan size={21} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">{tr("解析")}</span>
          </Button>
          <Button aria-label={tr("设置")} aria-describedby={updateDescription} className={`win-nav-item ${railPage === "settings" ? "is-selected" : ""}`}
            aria-current={railPage === "settings" ? "page" : undefined}
            onClick={() => { if (railPage !== "settings" || stack.length > 1) openRootPage({ kind: "settings" }); }}>
            <span className="win-nav-symbol relative"><ISettings size={21} strokeWidth={1.7} /><AppUpdateDot descriptionId={updateDescription} /></span>
            <span className="win-nav-copy">{tr("设置")}</span>
          </Button>
        </div>
        <div className="win-sidebar-bottom">
          <Button aria-label={capabilities.account ? tr("账号与个人中心") : tr("本机片库")} className="win-account" onClick={() => { setTab("profile"); if (capabilities.account && !user) setLoginOpen(true); }}>
            <Avatar size={34} hue={220} name={user?.nickname} icon={user ? undefined : <IUser size={17} />} />
            <span className="win-account-copy">
              <strong>{capabilities.account ? (user?.nickname || tr("登录 HGhubX")) : tr("本机片库")}</strong>
            </span>
          </Button>
          <span className="win-sidebar-version">HGhubX for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
}
