import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState, type CSSProperties, type Dispatch, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { api, fmtTime } from "../../shared/api/api";
import type { Episode, Post, VideoCard } from "../../shared/api/types";
import { useStore, type PageInput, type Toast } from "../../shared/model/store";
import { openLinePicker } from "../../shared/model/quickOverlays";
import { isPlaybackButtonAlwaysVisible, type PlaybackButton } from "../../shared/model/playbackControls";
import { Sheet } from "../../shared/ui/ui";
import { registerOverlayBack } from "../../shared/lib/back";
import { copyText } from "../../shared/lib/clipboard";
import { useIosDuoLayout } from "../../shared/lib/iosDuo";
import { PlaybackProgress, PlaybackTime, PlayerControls, type PlaybackClock, type PlayerDownloadOption, type VideoHandle } from "../playback";
import { nextQuickRate } from "../playback/playbackRates";
import type { FeedMeta } from "./useFeedActions";
import type { FeedPanel } from "./useFeedViewport";
import { PlaybackSettingsPanel } from "./PlaybackSettingsPanel";
import { PanelSwipeArea } from "./PanelSwipeArea";
import { DuoSeatedDeck, type SeatedTab } from "./DuoSeatedDeck";
import type { MobileGestureCue } from "./mobileHold";
import MobileGestureFeedback from "./MobileGestureFeedback";
import {
  IBack, IBoltF, IClose, ICompress, IList, ILockF, IMore, INext, IPauseF, IPlayF, ISearch, IVol, IVolMute,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { buildDownloadUrl, sanitizeFolderName } from "../../shared/lib/downloadLink";
import { startLocalDownload, startSeriesDownload } from "../../shared/lib/localDownload";
import { hasPlaybackCapability } from "../../shared/lib/demoSource";
import { appName } from "../../edition";

const VideoDetailsPanel = lazy(() => import("./VideoDetailsPanel"));
const EpisodesPanel = lazy(() => import("./Panels").then(m => ({ default: m.EpisodesPanel })));
const CommentsPanel = lazy(() => import("./Panels").then(m => ({ default: m.CommentsPanel })));
const ArticlePanel = lazy(() => import("./Panels").then(m => ({ default: m.ArticlePanel })));

function PanelFallback() {
  return <div className="flex-1 grid place-items-center py-10"><Loader className="w-6 h-6 spinner" /></div>;
}

type DuoDockPanel = Exclude<FeedPanel, "more" | null>;

type Props = {
  videoRef: RefObject<VideoHandle | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  isDesktop: boolean;
  active: boolean;
  fs: boolean;
  clean: boolean;
  idle: boolean;
  rotated: boolean;
  vpLandscape: boolean;
  theater: boolean;
  setTheater: Dispatch<SetStateAction<boolean>>;
  fullscreen: boolean;
  controlsLocked: boolean;
  paused: boolean;
  duration: number;
  rate: number;
  setRate: Dispatch<SetStateAction<number>>;
  effRate: number;
  gestureCue: MobileGestureCue | null;
  lockedRate: number;
  onUnlockSpeed: () => void;
  muted: boolean;
  setMuted: Dispatch<SetStateAction<boolean>>;
  volume: number;
  setVolume: (v: number) => void;
  swipeEp: boolean;
  setSwipeEp: (v: boolean) => void;
  preferHevc: boolean;
  setPreferHevc: (v: boolean) => void;
  hasQuality?: boolean;
  portraitFit: "contain" | "cover";
  setPortraitFit: Dispatch<SetStateAction<"contain" | "cover">>;
  playKey: string;
  curId: number;
  curEp: number;
  /** 当前播放已解析出的原始流地址，用于「下载」按钮拼地址。 */
  streamUrl?: string;
  kind: "video" | "post";
  meta: FeedMeta;
  liked?: boolean;
  collected?: boolean;
  likePending?: boolean;
  collectPending?: boolean;
  onLike?: () => Promise<void>;
  onFav?: () => Promise<void>;
  likeCount: number;
  collectCount: number;
  episodes: Episode[];
  related: VideoCard[];
  follows: number[];
  followPending: boolean;
  post?: Post;
  articleHtml: string;
  panel: FeedPanel;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  onSeatedDetailChange?: (open: boolean) => void;
  scrub: { pct: number; target: number } | null;
  barPct: number | null;
  onBarDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarUp: (e: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
  pickEp: (ep: number) => void;
  desktopNext: { disabled: boolean; title: string };
  onNext: () => void;
  lockControls: () => void;
  landscapeVideo?: boolean;
  enterFs?: (landscape: boolean) => void;
  toggleFull: () => void;
  exitFs: () => void;
  onFollow: () => Promise<void>;
  openTag: (tag: string) => void;
  openTagMenu: (selected?: string[]) => void;
  closePanels: () => void;
  pushPage: (page: PageInput) => void;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

export function FeedPlayerShellChrome({
  videoRef, barRef, playbackClock,
  isDesktop, active, fs, idle, rotated, vpLandscape, theater, setTheater, fullscreen, controlsLocked,
  paused, duration, rate, setRate, effRate, gestureCue, lockedRate, onUnlockSpeed,
  muted, setMuted, volume, setVolume, swipeEp, setSwipeEp, preferHevc, setPreferHevc, hasQuality = true, portraitFit, setPortraitFit,
  playKey, curId, curEp, kind, meta, liked = false, collected = false, likePending = false, collectPending = false, onLike, onFav, likeCount, collectCount, episodes, related,
  streamUrl,
  follows, followPending, post, articleHtml, panel, setPanel, onSeatedDetailChange,
  scrub, barPct, onBarDown, onBarMove, onBarUp,
  pickEp, desktopNext, onNext, lockControls, landscapeVideo = false, enterFs, toggleFull, exitFs,
  onFollow, openTag, openTagMenu, closePanels, pushPage, toast,
}: Omit<Props, "clean">) {
  const { capabilities, lineEpoch, platform, hiddenPlaybackButtons, downloadTemplate, downloadBrowserEnabled, downloadLocalEnabled, downloadDir, activeSource } = useStore();
  // 「下载」按钮：浏览器下载拼地址交给系统浏览器；本地下载直接落到本机目录。
  // dir 参数：多集取剧集名称，单集取当前资源站名称（如「爱奇艺」），都做文件夹名净化。
  const multiEpisode = episodes.length > 1;
  const downloadName = multiEpisode ? `${meta.title} 第${curEp}集` : meta.title;
  const downloadHref = downloadBrowserEnabled
    ? buildDownloadUrl(downloadTemplate, {
      name: downloadName,
      dir: sanitizeFolderName(multiEpisode ? meta.title : activeSource?.name, appName),
      streamUrl: streamUrl ?? "",
    })
    : null;
  const localDir = downloadDir.trim();
  const localDownloadReady = downloadLocalEnabled && !!localDir && !!streamUrl;
  const downloadOptions = useMemo<PlayerDownloadOption[]>(() => [
    ...(downloadHref ? [{ id: "browser", label: tr("浏览器下载"), hint: tr("交给外部下载服务") }] : []),
    ...(localDownloadReady ? [{ id: "local", label: tr("下载到本机"), hint: localDir }] : []),
    ...(localDownloadReady && episodes.length > 1
      ? [{ id: "series", label: tr("下载整部剧"), hint: tr("共 {0} 集", episodes.length) }]
      : []),
    ...(streamUrl ? [{ id: "copy", label: tr("复制视频地址"), hint: tr("当前集 m3u8 直链") }] : []),
  ], [downloadHref, episodes.length, localDownloadReady, localDir, streamUrl]);
  const copyStreamUrl = useCallback(() => {
    if (!streamUrl) return;
    void copyText(streamUrl).then(
      () => toast(tr("已复制视频地址"), "ok"),
      () => toast(tr("复制失败，请重试"), "info"),
    );
  }, [streamUrl, toast]);
  const openDownload = useCallback(() => {
    if (!downloadHref) return;
    void api.openUrl(downloadHref).catch(() => toast(tr("打开浏览器失败，请检查下载地址模板"), "info"));
  }, [downloadHref, toast]);
  const startLocal = useCallback(() => {
    if (!localDownloadReady || !streamUrl) return;
    void startLocalDownload({ url: streamUrl, dir: localDir, fileName: downloadName }).then((result) => {
      if (result.ok) {
        toast(tr("已开始下载，可在「下载」页查看进度"), "ok");
        return;
      }
      if (result.message.includes("已下载")) toast(tr("这个地址已经下载过了"), "info");
      else if (result.message.includes("正在下载")) toast(tr("这个地址正在下载中"), "info");
      else toast(`${tr("下载失败")}：${result.message}`, "info");
    });
  }, [downloadName, localDir, localDownloadReady, streamUrl, toast]);
  const startSeries = useCallback(() => {
    if (!localDownloadReady || episodes.length < 2) return;
    toast(tr("正在解析整部剧的播放地址…"), "info");
    void startSeriesDownload({ videoId: curId, title: meta.title, episodes, dir: localDir }).then((progress) => {
      if (progress.started === 0) {
        toast(tr("没有可下载的剧集"), "info");
        return;
      }
      toast(
        progress.skipped > 0
          ? `${tr("已加入 {0} 集下载，跳过 {1} 集", progress.started, progress.skipped)}`
          : `${tr("已加入 {0} 集下载", progress.started)}`,
        "ok",
      );
    });
  }, [curId, episodes, localDir, localDownloadReady, meta.title, toast]);
  const pickDownload = useCallback((id: string) => {
    if (id === "browser") openDownload();
    else if (id === "series") startSeries();
    else if (id === "copy") copyStreamUrl();
    else startLocal();
  }, [openDownload, startLocal, startSeries, copyStreamUrl]);
  const isHidden = (button: PlaybackButton) => !isDesktop
    && !isPlaybackButtonAlwaysVisible(button)
    && hiddenPlaybackButtons.includes(button);
  const duo = useIosDuoLayout(!isDesktop && platform === "ios");
  const duoSideDockCapable = !isDesktop && !fs && (duo.splitMode === "side-third" || duo.splitMode === "side-half");
  const openDockPanel = duoSideDockCapable && active && panel !== "more" ? panel : null;
  const duoDockedPanelOpen = openDockPanel !== null;
  const dockScope = `${playKey}:${lineEpoch}:${kind}:${duo.splitMode}`;
  const [lastDockPanel, setLastDockPanel] = useState<{ scope: string; panel: DuoDockPanel } | null>(null);
  const visibleDockPanel = openDockPanel ?? (active && duoSideDockCapable && lastDockPanel?.scope === dockScope ? lastDockPanel.panel : null);
  useLayoutEffect(() => {
    if (openDockPanel) {
      setLastDockPanel({ scope: dockScope, panel: openDockPanel });
      return;
    }
    if (!active || !duoSideDockCapable || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setLastDockPanel(null);
      return;
    }
    // Keep the outgoing DOM until the .26s slide completes; reopening cancels this cleanup.
    const timeout = window.setTimeout(() => setLastDockPanel(null), 300);
    return () => window.clearTimeout(timeout);
  }, [active, dockScope, duoSideDockCapable, openDockPanel]);
  const duoSeatedActive = !isDesktop && !fs && active && duo.splitMode === "seated";
  const [seatedTab, setSeatedTab] = useState<SeatedTab>("episodes");
  const seatedDetailOpen = duoSeatedActive && seatedTab === "detail";
  useEffect(() => {
    onSeatedDetailChange?.(seatedDetailOpen);
    return () => onSeatedDetailChange?.(false);
  }, [seatedDetailOpen, onSeatedDetailChange]);
  const canArticle = kind === "post" && !post?.video_url;
  const hasMedia = kind === "video" || !!post?.video_url;
  const requestedSeatedTab: SeatedTab | null = panel && panel !== "more" ? panel : null;
  const clearPanel = useCallback(() => setPanel(null), [setPanel]);
  useLayoutEffect(() => {
    if (!duoDockedPanelOpen) return undefined;
    return registerOverlayBack(() => {
      setPanel(null);
      return true;
    });
  }, [duoDockedPanelOpen, setPanel]);
  const playbackDisabled = kind === "video" && !hasPlaybackCapability(capabilities);
  // 灰条显示已缓冲到的位置：取「当前播放点所在的那一段」的末尾，跳进度后也不会指到别处。
  const [bufferedEnd, setBufferedEnd] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      const v = videoRef.current?.el();
      if (!v) return;
      const ranges = v.buffered;
      let end = 0;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) - 0.5 <= v.currentTime && v.currentTime <= ranges.end(i) + 0.5) { end = ranges.end(i); break; }
      }
      if (!end && ranges.length > 0) end = ranges.end(ranges.length - 1);
      setBufferedEnd((prev) => (Math.abs(prev - end) > 0.25 ? end : prev));
    }, 500);
    return () => window.clearInterval(timer);
  }, [videoRef]);
  // Resolve the next episode strictly by the source's episode array order (#361), never ep + 1 arithmetic.
  const curEpIndex = episodes.findIndex((ep) => ep.ep_num === curEp);
  const nextEpisode = curEpIndex >= 0 ? episodes[curEpIndex + 1] : undefined;
  const desktopTabs: readonly (readonly [DuoDockPanel, string])[] = [
    ...(canArticle ? ([["article", tr("图文详情")]] as const) : []),
    ["detail", tr("详情")],
    ...(kind === "video" && capabilities.detail.episodes ? ([["episodes", tr("选集")]] as const) : []),
    ...(capabilities.detail.comments ? ([["comments", tr("评论")]] as const) : []),
  ];
  const desktopPanelOpen = isDesktop && !!panel && panel !== "more";
  const liveMeta = { ...meta, like: likeCount, collect: collectCount };
  const landscapeStage = rotated || vpLandscape;
  const edgePad = landscapeStage ? 24 : 16;
  const fsSafeLeft = rotated ? `calc(var(--sat, 0px) + ${edgePad}px)` : `calc(var(--sal, 0px) + ${edgePad}px)`;
  const fsSafeRight = rotated ? `calc(var(--sab, 0px) + ${edgePad}px)` : `calc(var(--sar, 0px) + ${edgePad}px)`;
  const fsBottomBase = rotated
    ? "12px"
    : vpLandscape
      ? "max(10px, var(--native-sab, env(safe-area-inset-bottom, 0px)))"
      : "calc(var(--sab, 0px) + 12px)";
  const fsTopBase = rotated
    ? "10px"
    : vpLandscape
      ? "max(8px, var(--native-sat, env(safe-area-inset-top, 0px)))"
      : "calc(var(--sat, 0px) + 6px)";
  const fsHeaderRightPad = 24 + (hasQuality ? 50 : 0) + (!isHidden("mute") ? 42 : 0) + (hasMedia && !isHidden("lockControls") ? 42 : 0) + 36;
  const fsHeaderRightPadNarrow = 20 + (hasQuality ? 40 : 0) + (!isHidden("mute") ? 36 : 0) + (hasMedia && !isHidden("lockControls") ? 36 : 0) + 32;
  const activePct = barPct ?? (scrub ? scrub.pct / 100 : null);
  const scrubbing = activePct !== null;
  const detailBody = (onClose?: () => void) => (
    <VideoDetailsPanel meta={liveMeta} videoId={curId} episodeCount={episodes.length}
      related={capabilities.detail.related ? related : []} following={follows.includes(meta.authorId)} followPending={followPending}
      onFollow={() => void onFollow()} onTag={openTag} onBlockTag={tag => openTagMenu([tag])} onClose={onClose}
      onAuthor={() => { if (capabilities.catalog.authors && meta.authorId > 0) { closePanels(); pushPage({ kind: "user", id: meta.authorId, name: meta.author }); } }}
      onRelated={(video, visible) => { closePanels(); pushPage({ kind: "feed", videoIds: visible.map(item => item.id), index: visible.findIndex(item => item.id === video.id), title: tr("相关推荐") }); }} />
  );

  return (
    <>
      {/* 桌面控制条 */}
      {isDesktop && !playbackDisabled && (
        <PlayerControls
          paused={paused} duration={duration} rate={rate}
          buffered={duration > 0 ? Math.min(1, bufferedEnd / duration) : 0}
          clock={playbackClock}
          muted={muted} volume={volume} theater={theater} fullscreen={fullscreen}
          visible={active && !idle}
          seekEnabled={active && !controlsLocked}
          seekKey={playKey}
          dockInset={panel ? 372 : 0}
          nextDisabled={desktopNext.disabled}
          nextTitle={desktopNext.title}
          swipeEp={swipeEp}
          onToggleSwipe={() => { const next = !swipeEp; setSwipeEp(next); toast(next ? tr("上下划切集已开启") : tr("上下划切集已关闭"), "info", "playback-hint"); }}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={(t, source) => { videoRef.current?.seek(t, source); playbackClock.publish(t); }}
          onSeekInteraction={(phase, input, target, pointerTarget) => videoRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget })}
          onRate={(r) => { setRate(r); videoRef.current?.rate(r); }}
          onMute={() => setMuted((m) => !m)}
          onVolume={(v) => setVolume(v)}
          onLock={lockControls}
          onTheater={() => setTheater((v) => !v)}
          onFullscreen={toggleFull}
          onNext={onNext}
          onDownload={downloadOptions.length ? pickDownload : undefined}
          downloads={downloadOptions}
        />
      )}

      {!isDesktop && active && !controlsLocked &&
        <MobileGestureFeedback cue={gestureCue} lockedRate={lockedRate} onUnlock={onUnlockSpeed} />}

      {/* 移动端全屏顶部/底部柔光渐变底衬（无 backdrop-filter，保证亮画面控件清晰且不闪烁） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-idle-chrome mobile-fs-top-scrim" aria-hidden="true" />
          <div className="mobile-idle-chrome mobile-fs-header"
            data-rotated={rotated || undefined}
            style={{
              top: fsTopBase,
              paddingLeft: fsSafeLeft,
              paddingRight: rotated ? `calc(var(--sab, 0px) + ${fsHeaderRightPad}px)` : `calc(var(--sar, 0px) + ${fsHeaderRightPad}px)`,
              "--fs-hdr-pad-narrow": `${fsHeaderRightPadNarrow}px`,
            } as CSSProperties}>
            <Button onClick={exitFs} aria-label={tr("返回")}
              className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
              <IBack size={19} />
            </Button>
            <Button type="button" onClick={() => setPanel("detail")}
              aria-label={meta.title ? tr("查看详情：{0}", meta.title) : tr("视频详情")}
              className="mobile-fs-title-btn pressable">
              <span className="mobile-fs-title">{meta.title}</span>
            </Button>
            {kind === "video" && episodes.length > 0 && (
              capabilities.detail.episodes ? (
                <Button type="button" onClick={() => setPanel("episodes")}
                  aria-label={tr("选集，当前第 {0}/{1} 集", curEp, episodes.length)}
                  className="mobile-fs-ep-pill mobile-fs-ep-btn pressable">
                  {tr("第 {0}/{1} 集", curEp, episodes.length)}
                </Button>
              ) : (
                <span className="mobile-fs-ep-pill">{tr("第 {0}/{1} 集", curEp, episodes.length)}</span>
              )
            )}
          </div>
          <div className="mobile-idle-chrome mobile-fs-bottom-scrim" aria-hidden="true" />
        </>
      )}

      {/* 移动端全屏进度条（位于控制行上方，无重叠，闲置横拖画面可自动唤起） */}
      {!isDesktop && fs && (!idle || scrubbing) && (
        <div
          className={`absolute inset-x-0 z-30 ${scrubbing ? "" : "mobile-idle-chrome"}`}
          style={{
            bottom: idle ? fsBottomBase : `calc(${fsBottomBase} + 50px)`,
            paddingLeft: fsSafeLeft,
            paddingRight: fsSafeRight,
            height: 36,
            transition: "bottom .2s cubic-bezier(.2,0,0,1), opacity .25s ease",
          }}>
          <div ref={barRef} data-seek-bar data-scrubbing={scrubbing || undefined} className="relative h-full" style={{ touchAction: "none" }}
            onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={(e) => onBarUp(e, false)} onPointerCancel={(e) => onBarUp(e, true)}>
            <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-full overflow-hidden"
              style={{
                height: scrubbing ? 7 : 3,
                background: scrubbing ? "rgba(255,255,255,.32)" : "rgba(255,255,255,.26)",
                boxShadow: scrubbing ? "0 2px 12px rgba(0,0,0,.5)" : "none",
                transition: "height .16s cubic-bezier(.2,0,0,1), background-color .16s ease, box-shadow .16s ease",
              }}>
              <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} className="h-full rounded-full bg-white"
                style={{
                  boxShadow: scrubbing ? "0 0 12px rgba(255,255,255,.55)" : "none",
                  transition: scrubbing ? "none" : "width .25s linear",
                }} />
            </div>
            <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} position
              className="absolute top-1/2 rounded-full bg-white pointer-events-none"
              style={{
                width: scrubbing ? 15 : 9,
                height: scrubbing ? 15 : 9,
                transform: "translate(-50%, -50%)",
                boxShadow: scrubbing ? "0 0 0 4px rgba(255,255,255,.26), 0 2px 8px rgba(0,0,0,.6)" : "0 0 8px rgba(0,0,0,.55)",
                transition: scrubbing ? "width .14s ease, height .14s ease, box-shadow .14s ease" : "left .25s linear, width .14s ease, height .14s ease, box-shadow .14s ease",
              }} />
            {scrubbing && activePct !== null && (
              <div className="absolute left-1/2 -translate-x-1/2 -top-9 px-3 py-1 rounded-full hg-chip-strong backdrop-blur-md text-[13px] font-bold tabular-nums whitespace-nowrap pointer-events-none elev-2"
                style={{ boxShadow: "0 4px 16px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.14)" }}>
                <span className="text-white">{fmtTime(activePct * (duration || 0))}</span>
                <span className="hg-ink-4 font-medium"> / {fmtTime(duration)}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 移动端：沉浸全屏（安卓 WebView 不支持 Fullscreen API，改用应用内沉浸层） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-idle-chrome mobile-fs-controls absolute inset-x-0 z-40 flex items-center"
            style={{
              bottom: fsBottomBase,
              paddingLeft: fsSafeLeft,
              paddingRight: fsSafeRight,
            }}>
            <Button onClick={() => videoRef.current?.toggle()} aria-label={paused ? tr("播放") : tr("暂停")}
              className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
              {paused ? <IPlayF size={18} /> : <IPauseF size={17} />}
            </Button>
            {landscapeStage && kind === "video" && capabilities.detail.episodes && episodes.length > 1 && nextEpisode && !playbackDisabled && (
              <Button onClick={() => {
                pickEp(nextEpisode.ep_num);
                toast(tr("第 {0}集{1}", nextEpisode.ep_num, ` / ${episodes.length}`), "info", "playback-hint");
              }} aria-label={tr("下一集")} title={tr("下一集")}
                className="mobile-fs-btn mobile-fs-next hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                <INext size={16} />
              </Button>
            )}
            <PlaybackTime clock={playbackClock} duration={duration} padMinutes className="mobile-fs-time shrink-0 text-[12px] font-semibold hg-ink-2 tabular-nums" />
            <div className="ml-auto flex items-center gap-2 shrink-0">
              {kind === "video" && capabilities.detail.episodes && episodes.length > 1 && !isHidden("episodePicker") && (
                <Button onClick={() => setPanel("episodes")} aria-label={tr("选集")}
                  className="mobile-fs-pill hg-chip shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[12.5px] font-semibold hg-ink-2 pressable">
                  <IList size={15} /><span>{tr("选集")}</span>
                </Button>
              )}
              {!isHidden("rate") && <Button
                aria-label={tr("切换倍速，当前 {0} 倍", effRate)}
                onClick={() => {
                  onUnlockSpeed();
                  const next = nextQuickRate(effRate);
                  setRate(next);
                  videoRef.current?.rate(next);
                }}
                className={`mobile-fs-pill shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[13px] font-bold pressable ${effRate !== 1 ? "bg-white text-[#191919]" : "hg-chip hg-ink-2"}`}>
                <IBoltF size={12} />{effRate}x
              </Button>}
              {!isHidden("fullscreen") && <Button onClick={exitFs} aria-label={tr("退出全屏")}
                className="mobile-fs-exit mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                <ICompress size={17} />
              </Button>}
            </div>
          </div>
        </>
      )}

      {/* 选集 / 评论：桌面停靠在右侧（画面让位），iPhone Duo 展开停靠右侧或半折下方，普通移动端底部弹层 */}
      {isDesktop ? (
        <div className={`desktop-dock-panel ${desktopPanelOpen ? "is-open" : ""}`} aria-hidden={!desktopPanelOpen || undefined} inert={!desktopPanelOpen || undefined}>
          <div className="desktop-dock-inner">
            {desktopPanelOpen && (
              <>
                <div className="shrink-0 flex items-center gap-2 px-4 pt-3 pb-2.5 border-b border-[var(--ios-edge)]">
                  {desktopTabs.length > 1 ? (
                    <SegmentedControl className="flex-1 min-w-0" aria-label={tr("剧集面板")}
                      activeIndex={Math.max(0, desktopTabs.findIndex(([k]) => k === panel))}>
                      {desktopTabs.map(([k, l]) => (
                        <Button key={k} type="button" aria-pressed={panel === k} onClick={() => setPanel(k)}>{l}</Button>
                      ))}
                    </SegmentedControl>
                  ) : (
                    <span className="flex-1 text-[15px] font-bold text-on">{tr("视频详情")}</span>
                  )}
                  <Button type="button" onClick={() => setPanel(null)} aria-label={tr("关闭")} className="ios-icon-button">
                    <IClose size={15} />
                  </Button>
                </div>
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                  <Suspense fallback={<PanelFallback />}>
                    {panel === "detail" ? detailBody() : panel === "episodes" && kind === "video" && capabilities.detail.episodes ? (
                      <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                    ) : panel === "comments" && capabilities.detail.comments ? (
                      <CommentsPanel bare videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                    ) : panel === "article" && canArticle ? (
                      <ArticlePanel bare title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                    ) : null}
                  </Suspense>
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          {duoSideDockCapable && (
            <div className={`duo-dock-panel ${duoDockedPanelOpen ? "is-open" : ""}`} style={{ width: duo.dockWidth }} aria-hidden={!duoDockedPanelOpen || undefined} inert={!duoDockedPanelOpen || undefined}>
              <div className="duo-dock-inner">
                {visibleDockPanel && (
                  <>
                    {(visibleDockPanel === "detail" || visibleDockPanel === "episodes") && (
                      <div className="shrink-0 flex items-center gap-2 px-4 pt-3 pb-2">
                        {capabilities.detail.episodes ? (
                          <SegmentedControl className="flex-1" aria-label={tr("剧集面板")} activeIndex={visibleDockPanel === "detail" ? 0 : 1}>
                            {([["detail", tr("详情")], ["episodes", tr("选集")]] as const).map(([k, l]) => (
                              <Button aria-pressed={visibleDockPanel === k} key={k} onClick={() => setPanel(k)}>{l}</Button>
                            ))}
                          </SegmentedControl>
                        ) : (
                          <span className="flex-1 text-[15px] font-bold text-on">{tr("视频详情")}</span>
                        )}
                        <Button onClick={() => setPanel(null)} aria-label={tr("关闭")} className="ios-icon-button">
                          <IClose size={15} />
                        </Button>
                      </div>
                    )}
                    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                      <Suspense fallback={<PanelFallback />}>
                        {visibleDockPanel === "detail" ? detailBody()
                          : visibleDockPanel === "episodes" && capabilities.detail.episodes ? (
                            <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                          ) : visibleDockPanel === "comments" && capabilities.detail.comments ? (
                            <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                          ) : visibleDockPanel === "article" ? (
                            <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                          ) : null}
                      </Suspense>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {duoSeatedActive && (
            <DuoSeatedDeck
              topStageHeight={duo.topStageHeight} hingeGap={duo.hingeGap}
              videoRef={videoRef} barRef={barRef} playbackClock={playbackClock}
              paused={paused} duration={duration} effRate={effRate}
              setRate={setRate} onUnlockSpeed={onUnlockSpeed}
              muted={muted} setMuted={setMuted} onOpenMore={() => setPanel("more")}
              activePct={activePct} scrubbing={scrubbing}
              onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
              canEpisodes={kind === "video" && capabilities.detail.episodes}
              canComments={capabilities.detail.comments}
              canArticle={canArticle}
              hasMedia={hasMedia}
              requestedTab={requestedSeatedTab}
              onRequestConsumed={clearPanel}
              onTabChange={setSeatedTab}
              renderDetail={() => detailBody()}
              renderEpisodes={() => <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={clearPanel} />}
              renderComments={() => <CommentsPanel bare videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={clearPanel} />}
              renderArticle={() => <ArticlePanel bare title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={clearPanel} />}
            />
          )}

          <Sheet open={active && panel === "more"} label={tr("播放设置")} z={`playback-settings-overlay feed-panel-overlay${landscapeStage || duo.splitMode === "side-half" ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <PlaybackSettingsPanel
              rate={effRate} onRate={(value) => { onUnlockSpeed(); setRate(value); videoRef.current?.rate(value); }}
              preferHevc={preferHevc} onPreferHevc={setPreferHevc}
              portraitFit={portraitFit} onPortraitFit={setPortraitFit}
              showPortraitFit={!fs && !vpLandscape && !duoSeatedActive}
              hasMedia={hasMedia}
              playbackDisabled={playbackDisabled}
              muted={muted} onToggleMuted={() => setMuted(value => !value)}
              onLock={lockControls}
              collected={collected} collectPending={collectPending} onFav={onFav}
              liked={liked} likePending={likePending} onLike={onLike}
              canComments={capabilities.detail.comments} onOpenComments={() => setPanel("comments")}
              canSwipeEpisode={kind === "video" && capabilities.detail.episodes}
              swipeEp={swipeEp}
              onToggleSwipe={() => { const next = !swipeEp; setSwipeEp(next); toast(next ? tr("上下划切集已开启") : tr("上下划切集已关闭"), "info", "playback-hint"); }}
              canEpisodes={kind === "video" && capabilities.detail.episodes}
              onOpenEpisodes={() => setPanel("episodes")}
              canLines={capabilities.lines}
              onOpenLines={() => { setPanel(null); openLinePicker(); }}
              onReplay={() => {
                videoRef.current?.seek(0, "mobile_replay");
                playbackClock.publish(0);
                videoRef.current?.play("mobile_replay");
                setPanel(null);
                toast(tr("已从头重播"), "info", "playback-hint");
              }}
              fs={fs}
              fullscreenHidden={!duoSeatedActive && isHidden("fullscreen")}
              onToggleFullscreen={enterFs ? () => { setPanel(null); if (fs) exitFs(); else enterFs(landscapeVideo); } : undefined}
              onClose={() => setPanel(null)} />
          </Sheet>

          {/* 评论：移动端底部弹层（横屏全屏切右侧抽屉） */}
          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && panel === "comments" && capabilities.detail.comments} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-comments-sheet">
              {!duoSideDockCapable && !duoSeatedActive && panel === "comments" && capabilities.detail.comments && (
                <Suspense fallback={<PanelFallback />}>
                  <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          {/* 图文正文 */}
          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && panel === "article"} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-article-sheet">
              {!duoSideDockCapable && !duoSeatedActive && panel === "article" && (
                <Suspense fallback={<PanelFallback />}>
                  <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && (panel === "detail" || (panel === "episodes" && capabilities.detail.episodes))} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} label={panel === "detail" ? tr("视频详情") : tr("选集")} onClose={() => setPanel(null)}>
            <div className="video-details-sheet">
              {/* 双栏抽屉：详情 / 选集 */}
              <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
                {capabilities.detail.episodes ? (
                  <SegmentedControl className="flex-1" aria-label={tr("剧集面板")} activeIndex={panel === "detail" ? 0 : 1}>
                    {([["detail", tr("详情")], ["episodes", tr("选集")]] as const).map(([k, l]) => (
                      <Button aria-pressed={panel === k} key={k} onClick={() => setPanel(k)}>{l}</Button>
                    ))}
                  </SegmentedControl>
                ) : (
                  <span className="flex-1 text-[15px] font-bold text-on">{tr("视频详情")}</span>
                )}
                <Button onClick={() => setPanel(null)} aria-label={tr("关闭")}
                  className="ios-icon-button">
                  <IClose size={15} />
                </Button>
              </div>

              {panel === "detail" || (panel === "episodes" && capabilities.detail.episodes) ? (
                capabilities.detail.episodes ? (
                  <PanelSwipeArea panel={panel} onChange={setPanel} rotated={rotated} allowPullDownClose={!landscapeStage}>
                    <Suspense fallback={<PanelFallback />}>
                      {panel === "episodes" ? (
                        <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                      ) : detailBody()}
                    </Suspense>
                  </PanelSwipeArea>
                ) : (
                  <Suspense fallback={<PanelFallback />}>{detailBody()}</Suspense>
                )
              ) : null}
            </div>
          </Sheet>
        </>
      )}
    </>
  );
}

export function FeedMobileTopTools({
  isDesktop, controlsLocked, active, fs, idle, rotated, vpLandscape = false, clean,
  currentQuality, onToggleQuality, muted = false, onToggleMuted, onLock, onOpenMore,
  playbackDisabled = false, searchLabel, onSearch,
}: {
  isDesktop: boolean;
  controlsLocked: boolean;
  active: boolean;
  fs: boolean;
  idle: boolean;
  rotated: boolean;
  vpLandscape?: boolean;
  clean: boolean;
  currentQuality: "HD" | "SD" | null;
  onToggleQuality?: () => void;
  muted?: boolean;
  onToggleMuted?: () => void;
  onLock?: () => void;
  onOpenMore?: () => void;
  playbackDisabled?: boolean;
  searchLabel?: string;
  onSearch?: () => void;
}) {
  const { hiddenPlaybackButtons } = useStore();
  if (isDesktop || controlsLocked || !active || (fs && idle) || (!fs && clean)) return null;
  const isHidden = (button: PlaybackButton) => !isPlaybackButtonAlwaysVisible(button)
    && hiddenPlaybackButtons.includes(button);
  const showFsMute = fs && !!onToggleMuted && !isHidden("mute");
  const showFsLock = fs && !!onLock && !isHidden("lockControls");
  const showFsMore = fs && !!onOpenMore;
  return (
    <div className={`mobile-idle-chrome feed-mobile-top-tools absolute z-40 flex items-center ${fs ? "gap-1.5" : "gap-2"}`}
      data-rotated={rotated || undefined}
      style={{
        top: rotated
          ? 12
          : fs && vpLandscape
            ? "max(10px, var(--native-sat, env(safe-area-inset-top, 0px)))"
            : fs
              ? "calc(var(--sat, 0px) + 8px)"
              : "calc(var(--sat, 0px) + 6px)",
        right: rotated ? "calc(var(--sab, 0px) + 12px)" : "calc(var(--sar, 0px) + 12px)",
      }}>
      {onSearch && !fs && <Button type="button" aria-label={searchLabel ?? tr("搜索")} onClick={onSearch} className="feed-context-search pressable">
        <ISearch size={14} /><span>{searchLabel ?? tr("搜索")}</span>
      </Button>}
      {currentQuality && (onToggleQuality ? (
        <Button type="button"
          className={`feed-current-quality pressable${currentQuality === "HD" ? " is-hd" : ""}`}
          aria-pressed={currentQuality === "HD"}
          aria-label={tr("切换清晰度，当前 {0}", currentQuality === "HD" ? tr("高清") : tr("标清"))}
          onClick={onToggleQuality}>
          {currentQuality}
        </Button>
      ) : (
        <span className="feed-current-quality" aria-label={tr("当前清晰度：{0}", currentQuality === "HD" ? tr("高清") : tr("标清"))}>{currentQuality}</span>
      ))}
      {showFsMute && (
        <Button type="button" disabled={playbackDisabled}
          aria-label={muted ? tr("取消静音") : tr("静音")} aria-pressed={muted}
          onClick={onToggleMuted}
          className={`feed-top-tool-btn pressable${muted ? " is-active" : ""}`}>
          {muted ? <IVolMute size={16} /> : <IVol size={16} />}
        </Button>
      )}
      {showFsLock && (
        <Button type="button"
          aria-label={tr("锁定屏幕")} title={tr("锁定屏幕")}
          onClick={onLock}
          className="feed-top-tool-btn pressable">
          <ILockF size={16} />
        </Button>
      )}
      {showFsMore && (
        <Button type="button"
          aria-label={tr("更多播放设置")}
          onClick={onOpenMore}
          className="feed-top-tool-btn pressable">
          <IMore size={17} />
        </Button>
      )}
    </div>
  );
}
