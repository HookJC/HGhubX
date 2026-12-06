import { useEffect, useState, useSyncExternalStore } from "react";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import { IDownload } from "../../shared/ui/icons";
import { useStore } from "../../shared/model/store";
import { api } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { isUsableDownloadTemplate } from "../../shared/lib/downloadLink";
import {
  getDownloadPrefs, setAdSkip, setDownloadLimit, subscribeDownloadPrefs,
} from "../../shared/lib/localDownload";

/**
 * 设置 → 播放 → 下载按钮。
 * 两个入口各自有开关，互不影响，也都不清空已填的内容：
 * - 浏览器下载：拼出地址后用系统浏览器打开（交给外部下载服务）。
 * - 本地下载：直接下到本机目录，HLS 分片自动合并（有 ffmpeg 时再转封装成 mp4）。
 */
export default function DownloadLinkSetting() {
  const {
    downloadTemplate, setDownloadTemplate, downloadBrowserEnabled, setDownloadBrowserEnabled,
    downloadLocalEnabled, setDownloadLocalEnabled, downloadDir, setDownloadDir,
  } = useStore();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(downloadTemplate);
  const [dirDraft, setDirDraft] = useState(downloadDir);
  const [error, setError] = useState("");
  const [dirError, setDirError] = useState("");
  const prefs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs);

  useEffect(() => { setDraft(downloadTemplate); }, [downloadTemplate]);
  useEffect(() => { setDirDraft(downloadDir); }, [downloadDir]);

  const saveTemplate = (value: string) => {
    const next = value.trim();
    if (next && !isUsableDownloadTemplate(next)) {
      setError(tr("地址需要以 http:// 或 https:// 开头"));
      return;
    }
    setError("");
    setDownloadTemplate(next);
  };

  const saveDir = async (value: string) => {
    const next = value.trim();
    if (!next) {
      setDirError("");
      setDownloadDir("");
      return;
    }
    try {
      const result = await api.checkLocalDownloadDir(next);
      if (!result.ok) {
        setDirError(result.reason === "relative"
          ? tr("请填绝对路径，例如 D:\\Downloads")
          : result.message ?? tr("这个目录不可写"));
        return;
      }
      setDirError("");
      setDownloadDir(next);
    } catch (err) {
      setDirError(typeof err === "string" ? err : tr("目录不可用"));
    }
  };

  const pickDir = async () => {
    try {
      const picked = await api.pickLocalDownloadDir(dirDraft || undefined);
      if (!picked) return;
      setDirDraft(picked);
      void saveDir(picked);
    } catch {
      setDirError(tr("打开目录选择器失败，可以直接粘贴路径"));
    }
  };

  const summary = [
    downloadBrowserEnabled && downloadTemplate ? tr("浏览器") : "",
    downloadLocalEnabled && downloadDir ? `${tr("本地")} ${downloadDir}` : "",
    `${tr("同时")} ${prefs.limit}`,
  ].filter(Boolean).join(" · ") || tr("未配置，播放页不显示下载按钮");

  const stepLimit = (delta: number) => {
    const next = Math.max(prefs.minLimit, Math.min(prefs.maxLimit, prefs.limit + delta));
    if (next !== prefs.limit) void setDownloadLimit(next);
  };

  return <div className={`ios-settings-row ios-download-row${open ? " is-open" : ""}`}>
    <span className="ios-setting-icon" aria-hidden="true"><IDownload size={16} /></span>
    <div className="min-w-0">
      <div className="text-[14px] text-on">{tr("下载按钮")}</div>
      <div className="text-[12px] text-mut truncate">{summary}</div>
    </div>
    <Button className="ios-icon-button text-[13px] text-primary shrink-0" aria-expanded={open}
      onClick={() => { setError(""); setDirError(""); setOpen(v => !v); }}>{open ? tr("收起") : tr("配置")}</Button>
    {open && <div className="ios-download-editor">
      <section className="ios-download-block">
        <div className="ios-download-block-head">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("浏览器下载")}</div>
            <div className="text-[12px] text-mut">{tr("用系统浏览器打开下载页，交给外部服务处理")}</div>
          </div>
          <Toggle desktop on={downloadBrowserEnabled} onChange={setDownloadBrowserEnabled} label={tr("浏览器下载")} />
        </div>
        <label htmlFor="download-template" className="block text-[12px] text-mut mt-3 mb-2">{tr("下载地址模板")}</label>
        <Input id="download-template" aria-label={tr("下载地址模板")} value={draft} autoComplete="off" spellCheck={false}
          placeholder="http://192.168.100.10:31080/task2.html?name={name}&addr={addr}&dir={dir}"
          aria-invalid={!!error} className="w-full min-h-12 min-w-0 text-[13px]"
          onChange={event => { setDraft(event.target.value); setError(""); }}
          onKeyDownCapture={event => { if (event.key === "Enter") { event.preventDefault(); saveTemplate(draft); } }} />
        <p className="mt-2 text-[12px] text-mut leading-relaxed">
          {tr("{name} 换成片名（多集带「第N集」），{addr} 换成当前播放地址，{dir} 多集为剧集名称、单集为资源名（如 爱奇艺）；三者都会做 URL 编码，{dir} 还会去掉文件夹不允许的字符。模板没写 {addr} 时会自动补到末尾。")
          }
        </p>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
        <div className="ios-download-actions">
          <Button variant="secondary" className="min-h-10 px-4 text-[13px]" onClick={() => { setDraft(""); saveTemplate(""); }}>{tr("清空")}</Button>
          <Button variant="primary" className="min-h-10 px-4 text-[13px]" onClick={() => saveTemplate(draft)}>{tr("保存")}</Button>
        </div>
      </section>

      <section className="ios-download-block">
        <div className="ios-download-block-head">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("本地下载")}</div>
            <div className="text-[12px] text-mut">{tr("直接下载到本机目录，HLS 分片自动合并")}</div>
          </div>
          <Toggle desktop on={downloadLocalEnabled} onChange={setDownloadLocalEnabled} label={tr("本地下载")} />
        </div>
        <label htmlFor="download-dir" className="block text-[12px] text-mut mt-3 mb-2">{tr("下载目录")}</label>
        <div className="ios-download-dir-row">
          <Input id="download-dir" aria-label={tr("下载目录")} value={dirDraft} autoComplete="off" spellCheck={false}
            placeholder={"D:\\Downloads\\HGhubX"}
            aria-invalid={!!dirError} className="min-h-12 min-w-0 text-[13px]"
            onChange={event => { setDirDraft(event.target.value); setDirError(""); }}
            onKeyDownCapture={event => { if (event.key === "Enter") { event.preventDefault(); void saveDir(dirDraft); } }} />
          <Button variant="secondary" className="min-h-12 px-4 text-[13px] shrink-0" onClick={() => void pickDir()}>{tr("选择")}</Button>
        </div>
        <p className="mt-2 text-[12px] text-mut leading-relaxed">
          {tr("填绝对路径。文件名取片名（多集带「第N集」），HLS 会合并成一个文件；检测到 ffmpeg 时再无损转封装成 mp4，否则保留 .ts。下载、暂停、删除都在侧栏「下载」页里操作。")}
        </p>
        {dirError && <p role="alert" className="mt-2 text-[12px] text-danger">{dirError}</p>}
        <div className="ios-download-actions">
          <Button variant="secondary" className="min-h-10 px-4 text-[13px]" onClick={() => void saveDir("")}>{tr("清除")}</Button>
          <Button variant="primary" className="min-h-10 px-4 text-[13px]" onClick={() => void saveDir(dirDraft)}>{tr("保存")}</Button>
        </div>
      </section>

      <section className="ios-download-block">
        <div className="ios-download-block-head">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("下载中心")}</div>
            <div className="text-[12px] text-mut">{tr("同时下载数与广告过滤")}</div>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 mt-3">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("同时下载任务数")}</div>
            <div className="text-[12px] text-mut">{tr("默认 5 个，超出的任务排队等待")}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button aria-label={tr("减少")} className="ios-icon-button text-[16px]" disabled={prefs.limit <= prefs.minLimit}
              onClick={() => stepLimit(-1)}>−</Button>
            <span className="w-6 text-center text-[14px] font-semibold text-on tabular-nums">{prefs.limit}</span>
            <Button aria-label={tr("增加")} className="ios-icon-button text-[16px]" disabled={prefs.limit >= prefs.maxLimit}
              onClick={() => stepLimit(1)}>+</Button>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 mt-4">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("自动识别广告跳过")}</div>
            <div className="text-[12px] text-mut leading-relaxed">
              {tr("播放和下载时跳过「来自别的域名、单段时长很短」的 TS 分片；不确定的流不会动。")}
            </div>
          </div>
          <Toggle desktop on={prefs.adSkip} onChange={(on) => { void setAdSkip(on); }} label={tr("自动识别广告跳过")} />
        </div>
      </section>
    </div>}
  </div>;
}