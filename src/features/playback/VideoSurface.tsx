import { useContext, useEffect, useLayoutEffect, useImperativeHandle, useRef, forwardRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { createPortal } from "react-dom";
import type Hls from "hls.js";
import { isLinuxWebKit, isMobile, isPictureEnhanceSupported, platform } from "../../shared/api/api";
import { PageCoveredContext } from "../../shared/model/pageVisibility";
import { connectNativeMedia, playbackSource } from "./mediaTransport";
import { hlsErrorMessage, mediaErrorMessage } from "./mediaErrors";
import { mediaHost, mediaResource, observeHls, registerHlsVersion, usePlayerDiagnostics } from "../../shared/diagnostics/playbackDiagnostics";
import { usePlaybackActivity } from "./usePlaybackActivity";
import { useProxyPlaybackRecovery } from "./useProxyPlaybackRecovery";
import { createHlsRecovery, type HlsRecovery } from "./hlsRecovery";
import AmbientGlow, { isAmbientGlowSupported } from "./AmbientGlow";
import { superResolutionRequested, superResolutionVariant, type SuperResolutionVariant } from "./superResolutionRequest";
import type { PictureEnhancementSession } from "./PictureEnhancementCanvas";
import { useStore, type EnhanceStrength } from "../../shared/model/store";
import { setBalanceVolume } from "./balanceVolume";
import { tr } from "../../shared/i18n";
import { getDownloadPrefs, subscribeDownloadPrefs } from "../../shared/lib/localDownload";

const OUTRO_COUNTDOWN_SECS = 5;

type HlsCtor = typeof import("hls.js")["default"];
type MediaSourceCtor = { isTypeSupported?: (mime: string) => boolean };
type MseGlobal = typeof globalThis & {
  MediaSource?: MediaSourceCtor;
  ManagedMediaSource?: MediaSourceCtor;
  WebKitMediaSource?: MediaSourceCtor;
  SourceBuffer?: { prototype?: { appendBuffer?: unknown; remove?: unknown } };
  WebKitSourceBuffer?: { prototype?: { appendBuffer?: unknown; remove?: unknown } };
};

let cachedHlsCtor: HlsCtor | null = null;
let pendingHlsLoad: Promise<HlsCtor> | null = null;

function loadHls(): Promise<HlsCtor> {
  if (cachedHlsCtor) return Promise.resolve(cachedHlsCtor);
  if (!pendingHlsLoad) {
    pendingHlsLoad = import("hls.js").then(
      (module) => {
        const ctor = module.default;
        cachedHlsCtor = ctor;
        if (ctor.version) registerHlsVersion(ctor.version);
        return ctor;
      },
      (error) => {
        pendingHlsLoad = null;
        throw error;
      },
    );
  }
  return pendingHlsLoad;
}

/** Synchronous MSE/MMS probe matching hls.js so native MP4 / iOS / Linux paths never load hls.js. */
function canUseHlsJs(): boolean {
  if (cachedHlsCtor) return cachedHlsCtor.isSupported();
  if (typeof globalThis === "undefined") return false;
  const g = globalThis as MseGlobal;
  const mediaSource = g.ManagedMediaSource || g.MediaSource || g.WebKitMediaSource;
  if (!mediaSource || typeof mediaSource.isTypeSupported !== "function") return false;
  const sourceBuffer = g.SourceBuffer || g.WebKitSourceBuffer;
  if (
    sourceBuffer &&
    (!sourceBuffer.prototype ||
      typeof sourceBuffer.prototype.appendBuffer !== "function" ||
      typeof sourceBuffer.prototype.remove !== "function")
  ) {
    return false;
  }
  return (
    ["avc1.42E01E,mp4a.40.2", "av01.0.01M.08", "vp09.00.50.08"].some((codec) =>
      mediaSource.isTypeSupported!(`video/mp4;codecs=${codec}`),
    ) ||
    ["mp4a.40.2", "fLaC"].some((codec) => mediaSource.isTypeSupported!(`audio/mp4;codecs=${codec}`))
  );
}

type SuperResolutionComponent = typeof import("./SuperResolutionCanvas")["default"];
type PictureEnhancementComponent = typeof import("./PictureEnhancementCanvas")["default"];

export type VideoHandle = {
  el: () => HTMLVideoElement | null;
  play: (source?: string, automatic?: boolean) => void;
  retry: () => void;
  pause: () => void;
  toggle: () => void;
  seek: (t: number, source?: string) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
  rate: (r: number) => void;
  mute: (m: boolean) => void;
  volume: (v: number) => void;
  isActive: () => boolean;
  isPlayWanted: () => boolean;
};

type Props = {
  src: string;
  preferDirect?: boolean;
  poster?: string;
  autoPlay?: boolean;
  active?: boolean;
  fadeIn?: boolean;
  videoElementRef?: MutableRefObject<HTMLVideoElement | null>;
  measurementKey?: string;
  diagnosticContext?: Record<string, unknown>;
  muted?: boolean;
  loop?: boolean;
  fit?: "contain" | "cover";
  /** 换源后重新套用，避免切集时音量/倍速被浏览器重置 */
  volume?: number;
  rate?: number;
  /** Subtle color wash sampled from the current frame; requires a readable video source. */
  ambientGlow?: boolean;
  pictureEnhancement?: { enabled: boolean; strength?: EnhanceStrength };
  /** App-level volume leveling; the Settings toggle wires it into the Web Audio chain. */
  balanceVolume?: boolean;
  /** Settings-driven skip mode: `"intro"` for single/final episodes, `"both"` when a next episode exists. */
  skipTiming?: "intro" | "both";
  onTime?: (t: number) => void;
  onDuration?: (d: number) => void;
  onSize?: (w: number, h: number, measurementKey: string) => boolean | void;
  onPlay?: () => void;
  onPlaying?: () => void;
  onPause?: () => void;
  onWaiting?: () => void;
  onSeeked?: () => void;
  onEnded?: () => void;
  onError?: (msg: string) => void;
  onClearError?: () => void;
  onClick?: () => void;
  className?: string;
};

/** 只负责「播」：hls.js + video 元素，控制条由外层渲染。 */
const VideoSurface = forwardRef<VideoHandle, Props>(function VideoSurface(
  { src, preferDirect: preferDirectProp, poster, autoPlay = true, active = true, fadeIn = true, videoElementRef, measurementKey = src, diagnosticContext = {}, muted = false, loop = false, fit = "contain", volume = 1, rate = 1, ambientGlow = false, pictureEnhancement, balanceVolume = false, skipTiming,
    onTime, onDuration, onSize, onPlay, onPlaying, onPause, onWaiting, onSeeked, onEnded, onError, onClearError, onClick, className = "" },
  ref,
) {
  const effectiveVolume = isMobile ? 1 : volume;
  const videoRef = useRef<HTMLVideoElement>(null);
  const latestSource = useRef(src); latestSource.current = src;
  const attachedSource = useRef<string | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const recoveryRef = useRef<HlsRecovery | null>(null);
  const nearEndFiredRef = useRef(false);
  const introHandledSrcRef = useRef("");
  const outroHandledSrcRef = useRef("");
  const resumingSrcRef = useRef(false);
  const reportedSizeRef = useRef({ key: "", w: 0, h: 0 });
  const measurementRef = useRef({ key: measurementKey, onSize });
  measurementRef.current = { key: measurementKey, onSize };
  const [ready, setReady] = useState(false);
  const [outroCountdown, setOutroCountdown] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const pauseBufferSecs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs).pauseBuffer;
  const pausedRef = useRef(paused); pausedRef.current = paused;
  const pauseBufferRef = useRef(pauseBufferSecs); pauseBufferRef.current = pauseBufferSecs;
  const prevGoalRef = useRef(0);

  /**
   * 按「缓存时长」改写 hls 的缓冲窗口：
   * - 播放中：默认边看边缓 45 秒；若「缓存时长」比默认窗口大，按「缓存时长」预读（只往上抬，不往下压）。
   * - 暂停中：只往后缓「缓存时长」秒，到量就停；0 = 不限制，一路缓到本集结束（同时放开按字节的上限）。
   * 「缓存时长」= 0 时播放态仍用默认 45 秒，避免一开播就按"整集"预读把内存和流量打满。
   */
  const applyBufferWindow = (hls: Hls, isPaused: boolean, secs: number, kick: boolean) => {
    const playMax = isMobile ? 24 : 45;
    const playMaxMax = isMobile ? 45 : 90;
    const playMaxSize = isMobile ? 32 * 1000 * 1000 : 60 * 1000 * 1000;
    const v = videoRef.current;
    const dur = v && Number.isFinite(v.duration) ? v.duration : 0;
    const remain = dur > 0 && v ? Math.max(0, dur - v.currentTime) : 0;
    const cfg = hls.config as unknown as { maxBufferLength: number; maxMaxBufferLength: number; maxBufferSize: number };
    let goal = playMax;
    let goalSize = playMaxSize;
    if (isPaused) {
      // 0 = 不限制：缓到本集结尾为止；换源时还不知道时长（dur = 0），就先把窗口放到足够大，等拉流自会停在结尾
      goal = secs === 0 ? (dur > 0 ? Math.max(playMax, remain + playMax) : 24 * 3600) : secs;
      goalSize = secs === 0 ? 2 * 1024 * 1000 * 1000 : playMaxSize;
    } else if (secs > playMax) {
      // 播放态也尊重「缓存时长」：窗口抬到 secs，字节上限按 ~400 KB/s 折算，最多 512 MB
      goal = secs;
      goalSize = Math.min(512 * 1000 * 1000, Math.max(playMaxSize, secs * 400 * 1000));
    }
    cfg.maxBufferLength = goal;
    cfg.maxMaxBufferLength = Math.max(goal, playMaxMax);
    cfg.maxBufferSize = goalSize;
    trace("buffer.window", {
      paused: isPaused, pause_buffer_secs: secs, max_buffer_length: cfg.maxBufferLength, max_buffer_size: cfg.maxBufferSize,
    });
    // 上限放宽（暂停、或播放中把「缓存时长」调到比默认窗口大）后，之前可能已经缓满旧上限停了，
    // 要重新起加载才会继续往后补。
    const raised = goal > prevGoalRef.current + 0.5;
    prevGoalRef.current = goal;
    if (kick && (isPaused || raised)) { try { hls.startLoad(v ? v.currentTime : -1); } catch { /* ignore */ } }
  };
  const hostRef = useRef<HTMLDivElement>(null);
  const pageCovered = useContext(PageCoveredContext);
  const [inPip, setInPip] = useState(false);
  const [idleSuspended, setIdleSuspended] = useState(false);
  useEffect(() => {
    if (active || inPip) { setIdleSuspended(false); return; }
    const timer = window.setTimeout(() => setIdleSuspended(true), 20000);
    return () => window.clearTimeout(timer);
  }, [active, inPip]);
  const suspended = (pageCovered || idleSuspended) && !inPip;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  const store = useStore();
  const preferDirect = preferDirectProp ?? Boolean(store?.capabilities?.playback.mp4 && !store?.capabilities?.playback.hls);
  const skipPrefsRef = useRef<{ intro: number; outro: number; mode?: "intro" | "both" }>({ intro: 0, outro: 0, mode: skipTiming });
  skipPrefsRef.current = { intro: store?.skipIntroSecs ?? 0, outro: store?.skipOutroSecs ?? 0, mode: skipTiming };
  const querySuperResolution = superResolutionRequested();
  const enhanceEnabled = pictureEnhancement?.enabled ?? (store?.enhanceMode === "detail");
  const enhanceStrength = pictureEnhancement?.strength ?? store?.enhanceStrength ?? "standard";
  const enhancementSession = useRef<PictureEnhancementSession>({ key: measurementKey, enabled: enhanceEnabled, bypass: false });
  if (enhancementSession.current.key !== measurementKey || enhancementSession.current.enabled !== enhanceEnabled) {
    enhancementSession.current = { key: measurementKey, enabled: enhanceEnabled, bypass: false };
  }
  // WebKitGTK's hardware-decoded surfaces are unsafe to sample on affected drivers.
  const showEnhancement = enhanceEnabled && !querySuperResolution && isPictureEnhanceSupported();
  const [PictureEnhancementCanvas, setPictureEnhancementCanvas] = useState<PictureEnhancementComponent | null>(null);
  useEffect(() => {
    if (!active || !showEnhancement || PictureEnhancementCanvas) return;
    let cancelled = false;
    void import("./PictureEnhancementCanvas")
      .then(module => { if (!cancelled) setPictureEnhancementCanvas(() => module.default); })
      .catch(() => { /* The original video continues playing. */ });
    return () => { cancelled = true; };
  }, [active, showEnhancement, PictureEnhancementCanvas]);

  const srTestScale = store?.srTestScale ?? "auto";
  const srTestDetailGain = store?.srTestDetailGain ?? 1;
  const srTestPortraitContrast = store?.srTestPortraitContrast ?? 0;
  const srTestDeblock = store?.srTestDeblock ?? 0;
  const srTestGrain = store?.srTestGrain ?? 0;
  const srTestFaceMask = store?.srTestFaceMask ?? 0;
  const activeSuperResolutionVariant: SuperResolutionVariant = superResolutionVariant();
  const [SuperResolutionCanvas, setSuperResolutionCanvas] = useState<SuperResolutionComponent | null>(null);
  useEffect(() => {
    if (!active || !querySuperResolution || SuperResolutionCanvas) return;
    let cancelled = false;
    /* A hidden ?sr= opt-in loads the overlay and its shader chunk on demand. */
    void import("./SuperResolutionCanvas")
      .then(module => { if (!cancelled) setSuperResolutionCanvas(() => module.default); })
      .catch(() => { /* Native <video> remains the fallback. */ });
    return () => { cancelled = true; };
  }, [active, querySuperResolution, SuperResolutionCanvas]);
  const { trace, requestSeek } = usePlayerDiagnostics(videoRef, hlsRef, { ...diagnosticContext, active, resource: mediaResource(src) }, platform === "ios");
  const activity = usePlaybackActivity(videoRef, hlsRef, { active, autoPlay, src, trace });
  const proxyRecovery = useProxyPlaybackRecovery(videoRef, src, activity, trace);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const syncPip = () => setInPip(document.pictureInPictureElement === v);
    v.addEventListener("enterpictureinpicture", syncPip);
    v.addEventListener("leavepictureinpicture", syncPip);
    syncPip();
    return () => {
      v.removeEventListener("enterpictureinpicture", syncPip);
      v.removeEventListener("leavepictureinpicture", syncPip);
    };
  }, []);

  const reportSize = (v: HTMLVideoElement | null) => {
    if (!v || v !== videoRef.current || attachedSource.current !== latestSource.current || v.readyState < 1) return;
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    const current = measurementRef.current;
    if (w > 0 && h > 0 && (current.key !== reportedSizeRef.current.key || w !== reportedSizeRef.current.w || h !== reportedSizeRef.current.h)) {
      // A parent may reject an event during an item transition. Keep it eligible
      // for the next metadata/resize event instead of losing the size forever.
      if (current.onSize?.(w, h, current.key) !== false) {
        reportedSizeRef.current = { key: current.key, w, h };
      }
    }
  };

  useLayoutEffect(() => {
    // Re-emit existing metadata when the same source becomes current again.
    // A newly selected source is ignored until its transport has been attached.
    reportedSizeRef.current = { key: "", w: 0, h: 0 };
    reportSize(videoRef.current);
  }, [measurementKey, src, active]);

  useImperativeHandle(ref, () => ({
    el: () => videoRef.current,
    play: (source = "handle", automatic = false) => activity.play(source, automatic),
    retry: () => { if (activity.isActive()) proxyRecovery.retry("manual", true); },
    pause: () => activity.pause(),
    toggle: () => {
      const v = videoRef.current;
      if (!v) return;
      trace("toggle.request");
      if (v.paused) activity.play("toggle"); else activity.pause("toggle");
    },
    seek: (t: number, source = "handle") => {
      const v = videoRef.current;
      if (!v || !Number.isFinite(t)) return;
      // iOS 上直接赋到 duration 会卡在 ended 态，夹到结尾前 0.15s
      const dur = v.duration && Number.isFinite(v.duration) ? v.duration : 0;
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
      if (dur > 0 && target <= dur - 0.3) nearEndFiredRef.current = false;
      // Explicit seeks (history resume or manual scrub) take priority over automatic intro skip;
      // scrubbing into the outro window also lets the user watch the ending uninterrupted.
      introHandledSrcRef.current = latestSource.current;
      const outro = skipPrefsRef.current.outro;
      if (dur > 0 && outro > 0) {
        if (target >= dur - outro) outroHandledSrcRef.current = latestSource.current;
        else if (target < dur - outro - 1 && outroHandledSrcRef.current === latestSource.current) outroHandledSrcRef.current = "";
      }
      requestSeek(target, source);
      if (hlsRef.current) { try { hlsRef.current.startLoad(target); } catch { /* ignore */ } }
      const resume = !v.paused;
      try { v.currentTime = target; trace("seek.assigned", { target, source }); }
      catch (e) { trace("seek.rejected", { error_name: (e as Error).name }); throw e; }
      if (resume) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    },
    trace,
    rate: (r: number) => { const v = videoRef.current; if (v) v.playbackRate = r; },
    mute: (m: boolean) => { const v = videoRef.current; if (v) v.muted = m; },
    volume: (vol: number) => { const v = videoRef.current; if (v) v.volume = isMobile ? 1 : vol; },
    isActive: () => activity.isActive(),
    isPlayWanted: () => activity.isPlayWanted(),
  }), []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setBalanceVolume(video, balanceVolume && active);
    return () => setBalanceVolume(video, false);
  }, [balanceVolume, active]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src || suspended) return;
    onClearError?.();
    attachedSource.current = null;
    setReady(false);
    reportedSizeRef.current = { key: "", w: 0, h: 0 };
    nearEndFiredRef.current = false;
    introHandledSrcRef.current = "";
    outroHandledSrcRef.current = "";
    setOutroCountdown(null);
    const resume = proxyRecovery.resume();
    resumingSrcRef.current = Boolean(resume && resume.time > 0);
    const onVideoResize = () => reportSize(video);
    video.addEventListener("resize", onVideoResize);
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }

    let disposed = false;
    const source = playbackSource(src, canUseHlsJs(), preferDirect);
    let disconnectNative: (() => void) | undefined;

    /* 换源时先把音量/倍速套回去：hls 重新 attach 后浏览器会把它们重置成默认值 */
    const applySettings = () => {
      const v = videoRef.current;
      if (!v) return;
      v.volume = effectiveVolume;
      v.muted = muted;
      v.playbackRate = rate;
    };
    applySettings();
    attachedSource.current = src;

    const attachNative = () => {
      if (disposed || latestSource.current !== src || videoRef.current !== video) return;
      trace("source.load", { engine: "native", auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
      disconnectNative = connectNativeMedia(video, { ...source, engine: "native" }, {
        isCurrent: () => !disposed && latestSource.current === src && videoRef.current === video,
        onReady: () => { if (activity.isPlayWanted() && !resume) activity.play("native_autoplay", true); },
        onError: message => { trace("source.transport_error"); onError?.(message); },
      });
    };

    const attachHls = (Hls: HlsCtor) => {
      if (disposed || latestSource.current !== src || videoRef.current !== video) return;
      if (!Hls.isSupported()) {
        attachNative();
        return;
      }
      trace("source.load", { engine: "hls.js", auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
      const hls = new Hls({
        // 禁用从插播/内容引导 JSON 派生直连 URL 的可选功能。
        interstitialsController: undefined,
        contentSteeringController: undefined,
        enableInterstitialPlayback: false,
        // WKWebView 里 hls.js 的 worker 不稳，iOS 关掉
        enableWorker: platform !== "ios",
        // Prefer standard MSE on macOS; hls.js handles MMS-only fallback and seek recovery.
        preferManagedMediaSource: false,
        autoStartLoad: false,
        startFragPrefetch: true,
        capLevelToPlayerSize: true,
        startPosition: resume?.time ?? -1,
        // 边看边缓冲：多留一段余量，弱网时不容易一卡一卡；暂停时也会按这个上限继续往后缓存。
        maxBufferLength: isMobile ? 24 : 45,
        maxMaxBufferLength: isMobile ? 45 : 90,
        maxBufferSize: isMobile ? 32 * 1000 * 1000 : 60 * 1000 * 1000,
        backBufferLength: isMobile ? 12 : 24,
        maxBufferHole: 0.5,
        nudgeOffset: 0.25,
        nudgeMaxRetry: 6,
        manifestLoadingTimeOut: 24000,
        manifestLoadingMaxRetry: 0,
        fragLoadingTimeOut: 25000,
        fragLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 400,
      });
      // 换源/回到前台时如果还停在暂停态，直接套用「缓存时长」，否则会按默认窗口只缓 45 秒
      applyBufferWindow(hls, pausedRef.current, pauseBufferRef.current, false);
      hlsRef.current = hls;
      const recovery = createHlsRecovery({
        hls, video, url: source.url,
        isCurrent: () => hlsRef.current === hls,
        isActive: activity.isActive,
        resumePlayback: () => activity.play("media_recovery", true),
        onFatal: data => {
          const detail = `${data.type}/${data.details}/${data.response?.code ?? ""}/${String(data.reason ?? "").slice(0, 80)}`;
          (window as unknown as { __hlsErr?: string }).__hlsErr = detail;
          const readable = hlsErrorMessage(data.type, data.response?.code, data.details);
          onError?.(readable);
          if (data.type !== Hls.ErrorTypes.NETWORK_ERROR && data.type !== Hls.ErrorTypes.MEDIA_ERROR) {
            hls.destroy(); hlsRef.current = null;
          }
        },
      });
      recoveryRef.current = recovery;
      observeHls(hls, trace, Hls.Events);
      hls.loadSource(source.url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (activity.isActive()) hls.startLoad(resume?.time ?? -1);
        if (autoPlay && !resume) activity.play("manifest_autoplay", true);
      });
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        recovery.buffered();
        onClearError?.();
      });
      hls.on(Hls.Events.ERROR, (_e, data) => recovery.error(data));
    };

    if (source.engine === "hls.js") {
      if (cachedHlsCtor) {
        attachHls(cachedHlsCtor);
      } else {
        void loadHls().then(attachHls, () => {
          if (!disposed) onError?.(tr("视频加载失败，请重试"));
        });
      }
    } else {
      attachNative();
    }

    return () => {
      disposed = true;
      const releasingCovered = suspendedRef.current && latestSource.current === src;
      if (releasingCovered) proxyRecovery.stash("page_covered");
      attachedSource.current = null;
      disconnectNative?.();
      video.removeEventListener("resize", onVideoResize);
      recoveryRef.current?.dispose(); recoveryRef.current = null;
      trace("source.cleanup", releasingCovered ? { suspended: true } : undefined);
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      if (releasingCovered) {
        // Release Chromium/Android WebView MediaCodec & SurfaceTexture while covered by a stack page.
        video.srcObject = null;
        video.removeAttribute("src");
        video.load();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, preferDirect, proxyRecovery.revision, suspended]);

  useLayoutEffect(() => { recoveryRef.current?.activityChanged(); }, [activity.active]);

  // iOS 内联播放：部分 WKWebView 只认 HTML 属性
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.setAttribute("webkit-playsinline", "true");
  }, []);

  useEffect(() => { if (videoRef.current) videoRef.current.muted = muted; }, [muted]);
  useEffect(() => { if (videoRef.current) videoRef.current.volume = effectiveVolume; }, [effectiveVolume]);
  useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = rate; }, [rate]);

  const reapply = (v: HTMLVideoElement) => {
    v.volume = effectiveVolume;
    v.muted = muted;
    v.playbackRate = rate;
  };

  const handleVideoError = () => {
    if (hlsRef.current || suspendedRef.current) return;
    onError?.(mediaErrorMessage(videoRef.current?.error ?? null));
  };

  // 后端在改写播放列表时摘掉了广告分片，播放一开始就提示一句，让人知道中途会跳过。
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("hg:ad-skipped", () => {
      if (disposed) return;
      store?.toast(tr("检测到视频有广告，将为您智能跳过"), "info", "playback-ad");
    })
      .then(fn => { if (disposed) fn(); else unlisten = fn; })
      .catch(() => { /* 事件通道不可用时不提示，播放不受影响 */ });
    return () => { disposed = true; unlisten?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  /* 播放/暂停切换、或缓存时长改动时，重算缓冲窗口；换源后由 attachHls 自行套一次。 */
  useEffect(() => {
    const hls = hlsRef.current;
    if (!hls) return;
    applyBufferWindow(hls, paused, pauseBufferSecs, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, pauseBufferSecs, src]);

  const maybeSkipIntro = (v: HTMLVideoElement) => {
    const { intro, outro, mode } = skipPrefsRef.current;
    if (!mode || intro <= 0) return;
    if (resumingSrcRef.current || introHandledSrcRef.current === latestSource.current) return;
    const d = v.duration;
    if (!d || !Number.isFinite(d)) return;
    const minDur = intro + (mode === "both" ? outro : 0) + 15;
    introHandledSrcRef.current = latestSource.current;
    if (d <= minDur || v.currentTime >= intro - 0.5) return;
    const target = Math.min(d - 0.15, intro);
    if (hlsRef.current) { try { hlsRef.current.startLoad(target); } catch { /* ignore */ } }
    try {
      v.currentTime = target;
      onTime?.(target);
      trace("skip.intro", { target });
      store?.toast(tr("已跳过片头（{0}秒）", intro), "info", "playback-skip");
    } catch { /* ignore */ }
  };

  const finishOutroSkip = (immediate = false) => {
    const v = videoRef.current;
    setOutroCountdown(null);
    if (!v || v.paused || !activity.isActive() || nearEndFiredRef.current) return;
    nearEndFiredRef.current = true;
    trace("skip.outro", { time: v.currentTime, duration: v.duration, outro: skipPrefsRef.current.outro, immediate });
    store?.toast(tr("已跳过片尾，即将播放下一集"), "info", "playback-skip");
    onEnded?.();
  };

  useEffect(() => {
    if (outroCountdown === null) return;
    if (!active) { setOutroCountdown(null); return; }
    if (outroCountdown <= 0) {
      finishOutroSkip(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setOutroCountdown((prev) => (prev === null ? null : prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [outroCountdown, active]);

  const showAmbientGlow = ambientGlow && isAmbientGlowSupported();
  const outroPortalHost = outroCountdown !== null && outroCountdown > 0 && active
    ? (hostRef.current?.closest(".player-root") as HTMLElement | null)
    : null;

  return (
    <div ref={hostRef} className="relative isolate h-full w-full" style={{ position: "relative", isolation: "isolate", width: "100%", height: "100%", zIndex: 0 }}>
      {showAmbientGlow && active && <AmbientGlow videoRef={videoRef} active={active} />}
      {PictureEnhancementCanvas && showEnhancement && active && !suspended && (
        <PictureEnhancementCanvas key={measurementKey} videoRef={videoRef} fit={fit} strength={enhanceStrength}
          session={enhancementSession.current} onStatus={data => trace("picture_enhancement.mode", data)} />
      )}
      {SuperResolutionCanvas && querySuperResolution && active && (
        <SuperResolutionCanvas videoRef={videoRef} fit={fit} active={active}
          variant={activeSuperResolutionVariant}
          forceScale={srTestScale} detailGain={srTestDetailGain} portraitContrast={srTestPortraitContrast}
          deblock={srTestDeblock} grain={srTestGrain} faceMask={srTestFaceMask} />
      )}
      <video
        ref={(node) => {
          videoRef.current = node;
          if (videoElementRef) videoElementRef.current = node;
        }}
        poster={poster}
        playsInline
        crossOrigin={isLinuxWebKit ? undefined : "anonymous"}
        preload={active ? "auto" : "metadata"}
        muted={muted}
        loop={loop}
        onClick={onClick}
        className={`relative z-[1] w-full h-full ${showAmbientGlow ? "bg-transparent" : "bg-black"} ${fit === "cover" ? "object-cover" : "object-contain"} ${className}`}
        style={{ zIndex: 1, ...(fadeIn ? { opacity: ready ? 1 : 0, transition: "opacity .35s" } : undefined) }}
        onLoadedData={(e) => {
          const v = e.target as HTMLVideoElement;
          setReady(true);
          reapply(v);
          maybeSkipIntro(v);
          reportSize(v);
        }}
        onTimeUpdate={(e) => {
          const v = e.target as HTMLVideoElement;
          reportSize(v);
          onTime?.(v.currentTime);
          const d = v.duration;
          const { intro, outro, mode } = skipPrefsRef.current;
          if (
            mode === "both" && outro > 0 && !v.paused && activity.isActive()
            && d && Number.isFinite(d) && d > intro + outro + 15
            && v.currentTime >= d - outro
            && outroHandledSrcRef.current !== latestSource.current
            && !nearEndFiredRef.current
          ) {
            outroHandledSrcRef.current = latestSource.current;
            setOutroCountdown(OUTRO_COUNTDOWN_SECS);
            return;
          }
          // iOS 有时不触发 ended：靠近片尾自己补一次，保证自动连播（暂停态拖动不触发切集）
          if (!v.paused && activity.isActive() && d && Number.isFinite(d) && v.currentTime > d - 0.3 && !nearEndFiredRef.current) {
            nearEndFiredRef.current = true;
            onEnded?.();
          }
        }}
        onLoadedMetadata={(e) => {
          const v = e.target as HTMLVideoElement;
          reapply(v);
          onDuration?.(v.duration || 0);
          maybeSkipIntro(v);
          reportSize(v);
        }}
        onPlay={() => { setPaused(false); if (activity.isActive()) { onPlay?.(); onPlaying?.(); } }}
        onPause={() => { setPaused(true); setOutroCountdown(null); onPause?.(); }}
        onWaiting={() => onWaiting?.()}
        onSeeked={() => { setOutroCountdown(null); onSeeked?.(); }}
        onPlaying={(e) => {
          reportSize(e.target as HTMLVideoElement);
          if (activity.isActive()) onPlaying?.();
        }}
        onEnded={() => { if (activity.isActive()) onEnded?.(); }}
        onError={handleVideoError}
      />
      {outroPortalHost && outroCountdown !== null && outroCountdown > 0 && createPortal(
        <div
          role="status"
          data-no-edge-back=""
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute left-1/2 -translate-x-1/2 z-[45] flex items-center gap-2 px-3 py-1.5 rounded-full text-[12px] text-white whitespace-nowrap"
          style={{
            bottom: isMobile ? "calc(env(safe-area-inset-bottom, 0px) + 124px)" : "78px",
            background: "rgba(18, 21, 30, 0.92)",
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,.16), 0 6px 20px rgba(0,0,0,.45)",
          }}
        >
          <span className="tabular-nums font-medium">{tr("{0} 秒后跳过片尾", outroCountdown)}</span>
          <button
            type="button"
            onClick={() => setOutroCountdown(null)}
            className="px-2 py-0.5 rounded-full text-[11.5px] text-white/85 hover:text-white bg-white/12 pressable"
          >
            {tr("取消")}
          </button>
          <button
            type="button"
            onClick={() => finishOutroSkip(true)}
            className="px-2 py-0.5 rounded-full text-[11.5px] font-semibold text-white bg-primary/85 hover:bg-primary pressable"
          >
            {tr("立即下一集")}
          </button>
        </div>,
        outroPortalHost,
      )}
    </div>
  );
});

export default VideoSurface;
