import { Button, Input } from "../../shared/ui/ios/controls";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fmtTime } from "../../shared/api/api";
import { BufferingIndicator } from "./BufferingIndicator";
import { useSeekInput } from "./useSeekInput";
import PlaybackLock from "./PlaybackLock";
import VideoSurface, { type VideoHandle } from "./VideoSurface";
import { useInlinePlayerFullscreen } from "./useInlinePlayerFullscreen";
import { nextQuickRate, stepPlaybackRate } from "./playbackRates";
import "../../styles/post-player.css";
import { ICompress, IExpand, ILockF, IPauseF, IPlayF, IVol, IVolMute } from "../../shared/ui/icons";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { tr } from "../../shared/i18n";

type Props = {
  src: string;              // 原始 m3u8 地址
  scopeKey?: string | number;
  poster?: string;          // 已处理好的封面地址（本地协议）
  autoPlay?: boolean;
  active?: boolean;
  muted?: boolean;
  volume?: number;
  loop?: boolean;
  ambientGlow?: boolean;
  onEnded?: () => void;
  onPlaying?: () => void;
  onTogglePlay?: (playing: boolean) => void;
  onToggleMute?: () => void;
  onVolumeChange?: (v: number) => void;
  onSetMuted?: (m: boolean) => void;
  balanceVolume?: boolean;
  controls?: boolean;
  className?: string;
  diagnosticContext?: Record<string, unknown>;
};

export default function Player({
  src, scopeKey, poster, autoPlay, active = true, muted = false, volume = 1, loop = false, ambientGlow = false, balanceVolume = false, onEnded, onPlaying,
  onTogglePlay, onToggleMute, onVolumeChange, onSetMuted, controls = true, className = "", diagnosticContext = {},
}: Props) {
  const surfaceRef = useRef<VideoHandle>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activity = useMemo(() => ({
    play: (source: string, automatic?: boolean) => surfaceRef.current?.play(source, automatic),
    isActive: () => surfaceRef.current?.isActive() ?? active,
    isPlayWanted: () => surfaceRef.current?.isPlayWanted() ?? !!autoPlay,
  }), [active, autoPlay]);
  const { slotRef, wrapRef, host, full, fallback, toggleFull } = useInlinePlayerFullscreen({
    active, src, scopeKey, videoRef, activity,
  });
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  /* 短暂 HLS 缓冲（waiting→playing 几百毫秒内结束）不闪整屏转圈（issue #165）：
     媒体事件进入 waiting 延迟 300ms 再显示；seek/重试是用户动作，立即显示；
     退出 waiting 立即取消。 */
  const [showWaiting, setShowWaiting] = useState(false);
  const waitingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearWaitingTimer = () => { if (waitingTimer.current) { clearTimeout(waitingTimer.current); waitingTimer.current = null; } };
  const enterWaiting = (delayed: boolean) => {
    clearWaitingTimer();
    if (delayed) {
      waitingTimer.current = setTimeout(() => { waitingTimer.current = null; setShowWaiting(true); }, 300);
    } else {
      setShowWaiting(true);
    }
    setWaiting(true);
  };
  const leaveWaiting = () => { clearWaitingTimer(); setShowWaiting(false); setWaiting(false); };
  useEffect(() => clearWaitingTimer, []);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  useEffect(() => { setTime(0); setDuration(0); }, [src]);
  const [rate, setRate] = useState(1);
  const [errMsg, setErrMsg] = useState<string>("");
  const [controlsLocked, setControlsLocked] = useState(false);

  const seek = useSeekInput({
    time, duration, enabled: active && !controlsLocked, resetKey: src,
    onInteraction: (phase, input, target, pointerTarget) =>
      surfaceRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget }),
    onSeek: (rawTarget, input) => {
      const handle = surfaceRef.current;
      const video = videoRef.current;
      if (!handle || !video || !handle.isActive()) return;
      const dur = video.duration && Number.isFinite(video.duration) ? video.duration : 0;
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, rawTarget)) : Math.max(0, rawTarget);
      if (Math.abs(video.currentTime - target) > 0.01) enterWaiting(false);
      handle.seek(target, `legacy_${input}`);
      setTime(video.currentTime);
    },
  });

  /* 光标停在画面上不动时控制条也要收起来：原来只在鼠标移出画面（:hover 失效）时才淡出，
     鼠标一直搁在视频里就永远不收。改成按「最后一次指针/键盘活动」计时，播放中 2.8 秒
     无操作即进入 idle，CSS 用 data-idle 把控制条淡出并隐藏光标；移回、点击、滚轮、
     按键立刻唤醒并重新计时。暂停、拖进度、锁定控制时不收。 */
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<number | null>(null);
  const idlePaused = !playing || seek.scrubbing || controlsLocked;
  useEffect(() => {
    const clear = () => {
      if (idleTimer.current !== null) { window.clearTimeout(idleTimer.current); idleTimer.current = null; }
    };
    clear();
    setIdle(false);
    if (idlePaused) return undefined;
    const wake = () => {
      setIdle(false);
      clear();
      idleTimer.current = window.setTimeout(() => { idleTimer.current = null; setIdle(true); }, 2800);
    };
    wake();
    window.addEventListener("pointermove", wake, { passive: true });
    window.addEventListener("pointerdown", wake, { passive: true });
    window.addEventListener("wheel", wake, { passive: true });
    window.addEventListener("keydown", wake);
    return () => {
      clear();
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("wheel", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [idlePaused]);

  const toggle = () => surfaceRef.current?.toggle();

  const retry = () => {
    if (!surfaceRef.current?.isActive()) return;
    setErrMsg("");
    enterWaiting(false);
    setPlaying(false);
    surfaceRef.current.retry();
  };

  const cycleRate = () => {
    const next = nextQuickRate(rate);
    surfaceRef.current?.rate(next);
    setRate(next);
  };

  const shortcutState = useRef({ rate, duration, onToggleMute, toggleFull });
  shortcutState.current = { rate, duration, onToggleMute, toggleFull };
  useEffect(() => {
    if (!active || controlsLocked) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      const root = wrapRef.current;
      if (!root || root.closest("[inert]")) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"
        || target.isContentEditable || target.closest('[contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"]'))) {
        return;
      }
      const { rate: curRate, duration: curDur, onToggleMute: muteCb, toggleFull: fullCb } = shortcutState.current;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (target?.closest?.('[role="slider"]')) return;
        e.preventDefault();
        const delta = e.key === "ArrowLeft" ? -5 : 5;
        const video = videoRef.current;
        const curTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
        const dur = curDur > 0 ? curDur : (video?.duration && Number.isFinite(video.duration) ? video.duration : 0);
        const next = Math.max(0, dur > 0 ? Math.min(dur - 0.15, curTime + delta) : curTime + delta);
        surfaceRef.current?.seek(next, "keyboard_shortcut");
        setTime(next);
        return;
      }
      if (e.repeat) return;
      if (e.key === " ") {
        if (target?.closest?.('button, summary, [role="button"], a[href], select, [role="switch"], [role="menuitemradio"]')) return;
        e.preventDefault();
        surfaceRef.current?.toggle();
        return;
      }
      if (e.key === "[" || e.key === "]") {
        e.preventDefault();
        const next = stepPlaybackRate(curRate, e.key === "]" ? 1 : -1);
        surfaceRef.current?.rate(next);
        setRate(next);
        return;
      }
      switch (e.key.toLowerCase()) {
        case "k":
          e.preventDefault();
          surfaceRef.current?.toggle();
          break;
        case "m":
          if (muteCb) {
            e.preventDefault();
            muteCb();
          }
          break;
        case "f":
          e.preventDefault();
          fullCb();
          break;
        case "r":
          e.preventDefault();
          surfaceRef.current?.seek(0, "keyboard_replay");
          setTime(0);
          surfaceRef.current?.play("keyboard_replay");
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, controlsLocked, wrapRef]);

  const pct = duration > 0 ? (seek.time / duration) * 100 : 0;

  return (
    <div ref={slotRef} className={`post-player-slot ${className}`}>
      {createPortal(<div ref={wrapRef} className="post-player relative bg-black overflow-hidden"
        data-playing={playing} data-fullscreen={full} data-fullscreen-fallback={fallback} data-scrubbing={seek.scrubbing || undefined}
        data-idle={idle || undefined}>
        <div className="absolute inset-0" inert={controlsLocked}>
          <VideoSurface
            ref={surfaceRef}
            videoElementRef={videoRef}
            src={src}
            poster={poster}
            autoPlay={!!autoPlay}
            active={active}
            fadeIn={false}
            muted={muted}
            volume={volume}
            rate={rate}
            loop={loop}
            ambientGlow={ambientGlow}
            balanceVolume={balanceVolume}
            diagnosticContext={{ view: "post_detail", ...diagnosticContext }}
            onClick={toggle}
            onTime={setTime}
            onDuration={setDuration}
            onPlay={() => { setPlaying(true); onTogglePlay?.(true); }}
            onPlaying={() => { setPlaying(true); leaveWaiting(); setErrMsg(""); onPlaying?.(); }}
            onPause={() => { setPlaying(false); onTogglePlay?.(false); }}
            onWaiting={() => enterWaiting(true)}
            onSeeked={() => leaveWaiting()}
            onEnded={onEnded}
            onClearError={() => { setErrMsg(""); leaveWaiting(); }}
            onError={(m) => { setErrMsg(m); leaveWaiting(); setPlaying(false); }}
          />

          {errMsg && (
            <div role="alert" className="absolute left-2 top-2 right-2 z-30 max-w-[min(360px,calc(100%-16px))] rounded-xl bg-black/80 px-3 py-2 text-[12px] leading-snug text-red-300 border border-white/15 backdrop-blur-md">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all flex-1 min-w-0">{errMsg}</span>
                <Button onClick={retry} disabled={!active} className="shrink-0 min-h-8 px-3 rounded-full bg-white text-[#191919] text-[12px] font-semibold pressable">{tr("重试")}</Button>
              </div>
              <ErrorRecoveryActions variant="overlay" compact disabled={!active} className="mt-2 justify-start" />
            </div>
          )}

          {showWaiting && !errMsg && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <BufferingIndicator />
            </div>
          )}

          {!playing && !waiting && !errMsg && !controlsLocked && (
            <Button onClick={toggle} aria-label={tr("播放")}
              className="absolute inset-0 flex items-center justify-center">
              <span className="w-16 h-16 rounded-full bg-black/45 backdrop-blur-sm flex items-center justify-center elev-2 pressable">
                <IPlayF size={26} className="text-white ml-0.5" />
              </span>
            </Button>
          )}

          {controls && !controlsLocked && (
            <div className="player-inline-controls" role="group" aria-label={tr("播放控制")}>
              <div className="post-player-seek-row">
                <div className="post-player-seek-wrap">
                  {seek.scrubbing && (
                    <span className="post-player-seek-pill" style={{ left: `${Math.max(10, Math.min(90, pct))}%` }}>
                      <strong>{fmtTime(seek.time)}</strong><span> / {fmtTime(duration)}</span>
                    </span>
                  )}
                  <Input aria-label={tr("播放进度")} type="range" {...seek.inputProps}
                    className="hg-range" style={{ ...seek.inputProps.style, "--fill": `${pct}%` } as React.CSSProperties} />
                </div>
                <span className="post-player-time">{fmtTime(seek.time)} / {fmtTime(duration)}</span>
              </div>
              <div className="post-player-actions">
                <Button onClick={toggle} aria-label={playing ? tr("暂停") : tr("播放")} className="pressable">
                  {playing ? <IPauseF size={16} /> : <IPlayF size={16} />}
                </Button>
                <div className="post-player-vol-group">
                  <Button onClick={() => onToggleMute?.()} aria-label={muted ? tr("取消静音") : tr("静音")} className="pressable">
                    {muted ? <IVolMute size={16} /> : <IVol size={16} />}
                  </Button>
                  <Input aria-label={tr("音量")} type="range" min={0} max={1} step={0.05}
                    value={muted ? 0 : volume}
                    style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      onVolumeChange?.(next);
                      surfaceRef.current?.volume(next);
                      // 静音时拖动滑块即取消静音（音量存到新值）；点喇叭取消静音则恢复原音量。
                      if (muted && next > 0) {
                        if (onSetMuted) onSetMuted(false);
                        else onToggleMute?.();
                      }
                    }}
                    className="hg-range post-player-vol-range" />
                </div>
                <Button onClick={() => setControlsLocked(true)} aria-label={tr("锁定播放控制")} title={tr("锁定播放控制")} aria-pressed={false} className="pressable">
                  <ILockF size={16} />
                </Button>
                <Button onClick={cycleRate} aria-label={tr("播放速度 {0} 倍", rate)} className="text-[12px] font-bold text-white/85 pressable tabular-nums">{rate}x</Button>
                <Button onClick={toggleFull} aria-label={full ? tr("退出全屏") : tr("全屏")} aria-pressed={full} className="pressable">
                  {full ? <ICompress size={16} /> : <IExpand size={16} />}
                </Button>
              </div>
            </div>
          )}
        </div>
        {controlsLocked && <PlaybackLock active={active} onUnlock={() => setControlsLocked(false)} />}
      </div>, host)}
    </div>
  );
}
