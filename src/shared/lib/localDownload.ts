import { Channel } from "@tauri-apps/api/core";
import { api, type LocalDownloadBulkAction, type LocalDownloadPrefs, type LocalDownloadProgress, type LocalDownloadTask } from "../api/api";
import type { Episode } from "../api/types";
import { tr } from "../i18n";

/**
 * 本地下载的任务仓库。
 *
 * Rust 侧每个任务以**播放地址**为唯一键登记，接口立刻返回、后台跑；
 * 这里只做两件事：
 *  1. 轮询 `local_download_tasks` 给「下载」页和侧栏角标提供数据；
 *  2. 把「整部剧」拆成一次次 `local_download_start`（逐集解析播放地址）。
 */
let tasks: LocalDownloadTask[] = [];
const listeners = new Set<() => void>();
let timer: number | null = null;
let polling = false;

export const getDownloadTasks = () => tasks;

/** 正在下载（含排队/解析/转封装）的任务数，侧栏角标用。 */
export const runningDownloadCount = () =>
  tasks.filter((task) => !task.finished).length;

function emit() {
  listeners.forEach((fn) => fn());
}

export async function refreshDownloadTasks() {
  if (polling) return;
  polling = true;
  try {
    const next = await api.localDownloadTasks();
    tasks = next;
    emit();
  } catch {
    /* 非 Tauri 环境或命令不可用时保持上一次快照 */
  } finally {
    polling = false;
  }
}

export function subscribeDownloadTasks(fn: () => void) {
  listeners.add(fn);
  if (timer === null) {
    void refreshDownloadTasks();
    timer = window.setInterval(() => { void refreshDownloadTasks(); }, 800);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
}

const errorText = (error: unknown) =>
  typeof error === "string" ? error : error instanceof Error ? error.message : String(error);

export type StartDownloadResult = { ok: true } | { ok: false; message: string };

/** 发起一次本地下载；重复地址（同一下载中或已下过）会返回失败原因。 */
export async function startLocalDownload(params: {
  url: string;
  dir: string;
  fileName: string;
  title?: string;
}): Promise<StartDownloadResult> {
  const id = `dl-${Date.now()}-${Math.round(Math.random() * 1e4)}`;
  const channel = new Channel<LocalDownloadProgress>();
  // 进度以「下载」页的轮询为准，通道只用来让后端把事件发出来（保持接口一致）。
  channel.onmessage = () => {};
  try {
    await api.localDownload({
      id,
      url: params.url,
      dir: params.dir,
      fileName: params.fileName,
      title: params.title ?? params.fileName,
      onProgress: channel,
    });
    void refreshDownloadTasks();
    return { ok: true };
  } catch (error) {
    void refreshDownloadTasks();
    return { ok: false, message: errorText(error) };
  }
}

export async function cancelDownload(id: string) {
  await api.cancelLocalDownload(id).catch(() => false);
  void refreshDownloadTasks();
}

export async function pauseDownload(id: string) {
  await api.pauseLocalDownload(id).catch(() => false);
  void refreshDownloadTasks();
}

export async function resumeDownload(id: string) {
  await api.resumeLocalDownload(id).catch(() => false);
  void refreshDownloadTasks();
}

/** 多选批量操作：暂停 / 继续 / 删除 / 删除记录 / 删除记录并清除文件。 */
export async function bulkDownload(action: LocalDownloadBulkAction, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await api.bulkLocalDownload(action, ids).catch(() => ({ affected: 0 }));
  void refreshDownloadTasks();
  return result?.affected ?? 0;
}

export async function forgetDownload(id: string) {
  await api.forgetLocalDownload(id).catch(() => false);
  void refreshDownloadTasks();
}

/** 打开文件所在目录并选中它；失败时把原因交回去，交给调用方 toast。 */
export async function revealDownload(id: string) {
  try {
    await api.revealLocalDownload(id);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** 用系统默认播放器打开文件。 */
export async function openDownload(id: string) {
  try {
    await api.openLocalDownload(id);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/* ───────────────────────── 下载中心配置 ───────────────────────── */

let prefs: LocalDownloadPrefs = {
  limit: 5, adSkip: true, minLimit: 1, maxLimit: 16,
  connectTimeout: 5, idleTimeout: 30, wallTimeout: 60,
  minConnectTimeout: 1, maxConnectTimeout: 30, minIdleTimeout: 5, maxIdleTimeout: 120,
  minWallTimeout: 10, maxWallTimeout: 300,
  pauseBuffer: 60, maxPauseBuffer: 1800,
};
const prefListeners = new Set<() => void>();
let prefsLoaded = false;

export const getDownloadPrefs = () => prefs;

export function subscribeDownloadPrefs(fn: () => void) {
  prefListeners.add(fn);
  if (!prefsLoaded) {
    prefsLoaded = true;
    void refreshDownloadPrefs();
  }
  return () => { prefListeners.delete(fn); };
}

function setPrefs(next: LocalDownloadPrefs) {
  prefs = next;
  prefListeners.forEach((fn) => fn());
}

export async function refreshDownloadPrefs() {
  try {
    setPrefs(await api.localDownloadPrefs());
  } catch {
    /* 非 Tauri 环境保持默认值 */
  }
}

export async function setDownloadLimit(limit: number) {
  const next = await api.setLocalDownloadLimit(limit).catch(() => null);
  if (next) setPrefs(next);
  return prefs;
}

export async function setAdSkip(on: boolean) {
  const next = await api.setLocalAdSkip(on).catch(() => null);
  if (next) setPrefs(next);
  return prefs;
}

/** 超时配置：连接时间、中断时间（正文空闲）、完成时间（单分片总预算）。下一次请求立刻生效，不用重启。 */
export async function setTimeouts(connect: number, idle: number, wall: number) {
  const next = await api.setLocalTimeouts(connect, idle, wall).catch(() => null);
  if (next) setPrefs(next);
  return prefs;
}

/** 缓存时长：暂停时继续往后缓存多少秒；0 = 不限制。 */
export async function setPauseBuffer(secs: number) {
  const next = await api.setLocalPauseBuffer(secs).catch(() => null);
  if (next) setPrefs(next);
  return prefs;
}

/* ───────────────────────── 整部剧 ───────────────────────── */

export type SeriesProgress = { total: number; started: number; skipped: number; running: boolean };

let series: SeriesProgress = { total: 0, started: 0, skipped: 0, running: false };
const seriesListeners = new Set<() => void>();

export const getSeriesProgress = () => series;

export function subscribeSeriesProgress(fn: () => void) {
  seriesListeners.add(fn);
  return () => { seriesListeners.delete(fn); };
}

function setSeries(next: SeriesProgress) {
  series = next;
  seriesListeners.forEach((fn) => fn());
}

/** 从播放页发起「下载整部剧」：逐集解析地址，交给后端排队（后端限两路并发）。 */
export function startSeriesDownload(params: {
  videoId: number;
  title: string;
  episodes: Episode[];
  dir: string;
}): Promise<SeriesProgress> {
  const { videoId, title, episodes, dir } = params;
  setSeries({ total: episodes.length, started: 0, skipped: 0, running: true });
  return (async () => {
    let started = 0;
    let skipped = 0;
    for (const episode of episodes) {
      const ep = Number(episode.ep_num ?? 0);
      if (!Number.isFinite(ep)) { skipped += 1; continue; }
      try {
        const info = await api.play(videoId, ep);
        const url = info?.streams?.main || info?.video_url || info?.streams?.hevc || info?.video_url_hevc || "";
        if (!url) { skipped += 1; continue; }
        const result = await startLocalDownload({
          url,
          dir,
          fileName: `${title} 第${ep}集`,
          title: `${title} 第${ep}集`,
        });
        if (result.ok) started += 1;
        else skipped += 1;
      } catch {
        skipped += 1;
      }
      setSeries({ total: episodes.length, started, skipped, running: true });
    }
    setSeries({ total: episodes.length, started, skipped, running: false });
    return { total: episodes.length, started, skipped, running: false };
  })();
}