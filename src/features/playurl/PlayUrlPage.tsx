import { lazy, Suspense, useEffect, useState } from "react";
import { api } from "../../shared/api/api";
import { copyText } from "../../shared/lib/clipboard";
import { buildDownloadUrl, sanitizeFolderName } from "../../shared/lib/downloadLink";
import { startLocalDownload } from "../../shared/lib/localDownload";
import { Button, Input } from "../../shared/ui/ios/controls";
import { IBack, IDownload, IFolder, ILink, IPlayF, ITrash } from "../../shared/ui/icons";
import { Sheet } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";
import { useStore } from "../../shared/model/store";
import { EMPTY_PLAY_DRAFT, PLAY_DRAFT_KEY, readDraft, writeDraft, type PlayDraft } from "../../shared/storage/storage";
import { Loader } from "../../shared/ui/ios/effects";
import { appName } from "../../edition";

const Player = lazy(() => import("../playback/Player"));

const RECENT_KEY = "hghubx:playurl:recent";
const RECENT_MAX = 8;

function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function writeRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); } catch { /* 存不下就只影响历史列表 */ }
}

/** 只接受 http(s) 直链，顺手去掉首尾空白与误粘贴的引号。 */
function normalizeUrl(raw: string): string {
  return raw.trim().replace(/^[<"']+|[>"']+$/g, "").trim();
}

function isPlayableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.host;
  } catch {
    return false;
  }
}

/** 下载目录缺省为当天日期（本地时区，紧凑纯数字，如 20261207）。 */
export function defaultDownloadDir(): string {
  const d = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/** 下载名称缺省为发起下载时的本地时间（时分秒，便于排序）。 */
export function defaultDownloadName(): string {
  const d = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * 设置页同款页面：左侧栏「播放」→ 右侧填 m3u8/mp4 直链 → 转到首页全屏播放。
 * 直链交给首页的 CustomPlayView，由它用正式播放器（hls.js + 本地代理）放，
 * 所以防盗链/分片请求都跟站内视频走同一条链路。
 */
export default function PlayUrlPage({ onBack }: { onBack: () => void }) {
  const { setCustomPlay, setTab } = useStore();
  // 切到别的页面再回来（以及重启）都保留已填写的地址 / 目录 / 名称。
  const [initial] = useState<PlayDraft>(() => readDraft(PLAY_DRAFT_KEY, EMPTY_PLAY_DRAFT));
  const [url, setUrl] = useState(initial.url);
  const [dir, setDir] = useState(initial.dir);
  const [name, setName] = useState(initial.name);
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [error, setError] = useState("");

  useEffect(() => {
    const draft: PlayDraft = { url, dir, name };
    writeDraft(PLAY_DRAFT_KEY, draft);
  }, [url, dir, name]);

  const play = (raw: string) => {
    const next = normalizeUrl(raw);
    if (!next) { setError(tr("请先填入播放地址")); return; }
    if (!isPlayableUrl(next)) { setError(tr("地址需要以 http:// 或 https:// 开头，且指向 m3u8 / mp4 直链")); return; }
    setError("");
    const list = [next, ...recent.filter(item => item !== next)].slice(0, RECENT_MAX);
    setRecent(list);
    writeRecent(list);
    setCustomPlay({ url: next, dir: dir.trim(), name: name.trim() });
    setTab("home");
  };

  const removeRecent = (target: string) => {
    const list = recent.filter(item => item !== target);
    setRecent(list);
    writeRecent(list);
  };

  return <div className="ios-page ios-settings-page absolute inset-0 bg-bg flex flex-col">
    <div className="ios-subpage-header shrink-0">
      <div className="ios-subpage-bar">
        <Button onClick={onBack} aria-label={tr("返回")} className="ios-nav-btn"><IBack size={20} /></Button>
        <h1 className="text-[17px] font-bold text-on">{tr("播放")}</h1>
      </div>
    </div>
    <div className="ios-page-body flex-1 min-h-0 scroll-y pt-3 pb-10">
      <div className="flex flex-col gap-3">
        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><ILink size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("播放地址")}</div>
                <div className="text-[12px] text-mut">{tr("填 m3u8（或 mp4）直链，回车或点按钮转到首页全屏播放")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row flex-wrap" style={{ gap: 10 }}>
                  <Input
                    value={url}
                    onChange={(e) => { setUrl(e.target.value); if (error) setError(""); }}
                    placeholder="https://example.com/hls/index.m3u8"
                    aria-label={tr("播放地址")}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="w-full"
                    onKeyDown={(e) => { if (e.key === "Enter") play(url); }}
                    data-playurl-input=""
                  />
                  <div className="flex w-full flex-wrap items-center gap-2">
                    <Button variant="primary"
                      className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-(--r-ctl) px-5 text-[14px] font-semibold"
                      onClick={() => play(url)}>
                      <IPlayF size={15} />{tr("在首页播放")}
                    </Button>
                    <Button variant="secondary"
                      className="inline-flex h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-(--r-ctl) px-5 text-[13px]"
                      onClick={() => { setUrl(""); setError(""); }} disabled={!url && !error}>
                      {tr("清空")}
                    </Button>
                  </div>
                  {error && <div role="alert" className="w-full text-[12px] text-red-400">{error}</div>}
                </div>
              </div>
            </div>
          </div>
          <p className="mt-2 px-1 text-[12px] leading-relaxed text-mut">
            {tr("地址只在本机播放，不会上传；播放走和站内视频相同的链路（本地代理、缓存时长、超时配置都生效），首页左上角「返回」可退回推荐。")}
          </p>
        </section>

        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IFolder size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("下载参数")}</div>
                <div className="text-[12px] text-mut">{tr("首页播放时下载按钮会使用这里的目录和名称")}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                <div className="ios-settings-row" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", alignItems: "start", gap: "14px 16px" }}>
                  <div className="flex min-w-0 w-full items-center gap-2">
                    <div className="shrink-0 text-[13px] text-on">{tr("目录")}</div>
                    <Input value={dir} onChange={(e) => setDir(e.target.value)}
                      placeholder={tr("留空则使用当前日期，如 {0}", defaultDownloadDir())}
                      aria-label={tr("下载目录")} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                      className="min-w-0 flex-1" data-playurl-dir="" />
                  </div>
                  <div className="flex min-w-0 w-full items-center gap-2">
                    <div className="shrink-0 text-[13px] text-on">{tr("名称")}</div>
                    <Input value={name} onChange={(e) => setName(e.target.value)}
                      placeholder={tr("留空则使用下载时间，如 165811")}
                      aria-label={tr("下载名称")} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                      className="min-w-0 flex-1" data-playurl-name="" />
                  </div>
                </div>
              </div>
            </div>
          </div>
          <p className="mt-2 px-1 text-[12px] leading-relaxed text-mut">
            {tr("目录缺省为当天日期，名称缺省为发起下载时的时间；两者都可在下载前修改。")}
          </p>
        </section>

        <section className="ios-settings-section">
          <div className="ios-setting-group ios-settings-frame" data-open="true">
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IPlayF size={16} /></span>
              <div className="min-w-0">
                <div className="text-[14px] text-on">{tr("最近播放")}</div>
                <div className="text-[12px] text-mut">{tr("点一行填回输入框，最多留 {0} 条", String(RECENT_MAX))}</div>
              </div>
            </div>
            <div className="ios-settings-panel">
              <div className="ios-settings-fields">
                {recent.length === 0 && <div className="ios-settings-row">
                  <div className="text-[13px] text-mut">{tr("还没有记录，播放过的地址会留在这里")}</div>
                </div>}
                {recent.map(item => <div key={item} className="ios-settings-row" data-playurl-recent="">
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => { setUrl(item); setError(""); }}>
                    <div className="truncate text-[13px] text-on">{item}</div>
                  </button>
                  <Button aria-label={tr("删除这条记录")} className="ios-icon-button shrink-0" onClick={() => removeRecent(item)}>
                    <ITrash size={15} />
                  </Button>
                </div>)}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>;
}

/** 首页的自定义播放：占满首页内容区，正式播放器 + 音量/下载控制 + 一条返回栏。 */
export function CustomPlayView({ url, dir, name, onClose }: { url: string; dir?: string; name?: string; onClose: () => void }) {
  const { muted, volume, setMuted, setVolume, ambientGlow, balanceVolume,
    downloadTemplate, downloadBrowserEnabled, downloadLocalEnabled, downloadDir, toast } = useStore();
  const [downloadOpen, setDownloadOpen] = useState(false);
  // 目录/名称取播放页填写的值；留空则分别用当天日期（如 20261207）与发起下载时的时间。
  // 目录名一律不含空格：非法字符由 sanitizeFolderName 转为下划线，用户填写的空格也一并去掉。
  const downloadName = sanitizeFolderName(name || defaultDownloadName(), appName);
  const downloadFolder = sanitizeFolderName(dir || defaultDownloadDir(), appName).replace(/\s+/g, "")
    || defaultDownloadDir();
  const browserHref = downloadBrowserEnabled
    ? buildDownloadUrl(downloadTemplate, { name: downloadName, dir: downloadFolder, streamUrl: url })
    : null;
  // Rust 本地下载要求绝对路径：播放页填绝对路径直接用；相对目录（含缺省日期）落到设置目录的子级。
  const rawDir = (dir ?? "").trim();
  const absoluteDir = /^[A-Za-z]:[\\/]/.test(rawDir) || rawDir.startsWith("/");
  const settingsDir = downloadDir.trim();
  const sep = /^[A-Za-z]:[\\/]/.test(settingsDir) || settingsDir.includes("\\") ? "\\" : "/";
  const localDir = absoluteDir
    ? rawDir
    : settingsDir ? `${settingsDir.replace(/[\\/]+$/, "")}${sep}${downloadFolder}` : "";
  const localReady = downloadLocalEnabled && !!localDir;

  const openBrowser = () => {
    if (!browserHref) return;
    void api.openUrl(browserHref).catch(() => toast(tr("打开浏览器失败，请检查下载地址模板"), "info"));
  };
  const startLocal = () => {
    if (!localReady) return;
    void startLocalDownload({ url, dir: localDir, fileName: downloadName }).then((result) => {
      if (result.ok) toast(tr("已开始下载，可在「下载」页查看进度"), "ok");
      else if (result.message.includes("已下载")) toast(tr("这个地址已经下载过了"), "info");
      else if (result.message.includes("正在下载")) toast(tr("这个地址正在下载中"), "info");
      else toast(`${tr("下载失败")}：${result.message}`, "info");
    });
  };
  const copyUrl = () => {
    void copyText(url).then(
      () => toast(tr("已复制视频地址"), "ok"),
      () => toast(tr("复制失败，请重试"), "info"),
    );
  };

  return <div className="absolute inset-0 bg-black flex flex-col" data-custom-play="">
    <div className="flex shrink-0 items-center gap-3 px-4 py-2.5" style={{ paddingTop: "max(10px, var(--sat, 10px))" }}>
      <Button onClick={onClose} className="ios-nav-btn shrink-0" aria-label={tr("返回推荐")}><IBack size={20} /></Button>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold leading-tight text-on">{tr("自定义播放")}</div>
        <div className="truncate text-[11px] leading-tight text-mut">{url}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button onClick={() => setDownloadOpen(true)} aria-label={tr("下载")} className="ios-icon-button">
          <IDownload size={16} />
        </Button>
      </div>
    </div>
    <div className="relative flex-1 min-h-0">
      <Suspense fallback={<div className="absolute inset-0 flex items-center justify-center"><Loader className="w-9 h-9 spinner" /></div>}>
        <Player src={url} autoPlay active controls muted={muted} volume={volume}
          onToggleMute={() => setMuted((m) => !m)} onVolumeChange={setVolume} onSetMuted={setMuted}
          ambientGlow={ambientGlow} balanceVolume={balanceVolume} className="w-full h-full"
          diagnosticContext={{ view: "custom_play" }} />
      </Suspense>
    </div>
    <Sheet open={downloadOpen} label={tr("下载")} onClose={() => setDownloadOpen(false)}>
      <div className="flex flex-col p-2">
        <div className="px-3 py-2 text-[12px] leading-relaxed text-mut">
          {tr("目录 {0} · 名称 {1}", downloadFolder, downloadName)}
        </div>
        {browserHref && <Button className="ios-settings-row text-left pressable" onClick={() => { setDownloadOpen(false); openBrowser(); }}>
          <span className="ios-setting-icon"><IDownload size={16} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr("浏览器下载")}</div>
            <div className="text-[12px] text-mut">{tr("交给外部下载服务")}</div>
          </div>
        </Button>}
        {localReady && <Button className="ios-settings-row text-left pressable" onClick={() => { setDownloadOpen(false); startLocal(); }}>
          <span className="ios-setting-icon"><IFolder size={16} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr("下载到本机")}</div>
            <div className="text-[12px] text-mut">{localDir}</div>
          </div>
        </Button>}
        <Button className="ios-settings-row text-left pressable" onClick={() => { setDownloadOpen(false); copyUrl(); }}>
          <span className="ios-setting-icon"><ILink size={16} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr("复制视频地址")}</div>
            <div className="text-[12px] text-mut">{tr("当前 m3u8 直链")}</div>
          </div>
        </Button>
        {!browserHref && !localReady && <div className="px-3 py-2 text-[12px] text-mut">
          {tr("请先在设置里配置下载模板或本机目录")}
        </div>}
      </div>
    </Sheet>
  </div>;
}