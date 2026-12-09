import { useState, useSyncExternalStore } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { IClock } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { getDownloadPrefs, setPauseBuffer, subscribeDownloadPrefs } from "../../shared/lib/localDownload";

const DEFAULT_SECS = 60;
const STEP = 30;

/**
 * 设置 → 播放 → 缓存时长。
 *
 * 暂停后会继续往后缓存一段视频（拖动/续播不用等再拉流），到量就停，避免长时间挂机白耗流量。
 * 0 表示不限制：一直缓到本集缓存完。值由 VideoSurface 在暂停/恢复时直接改写 hls 缓冲上限。
 */
export default function PauseBufferSetting() {
  const [open, setOpen] = useState(false);
  const prefs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs);

  const secs = prefs.pauseBuffer;
  const label = secs === 0 ? tr("不限制") : `${secs}s`;
  const step = (delta: number) => {
    const next = Math.max(0, Math.min(prefs.maxPauseBuffer, secs + delta));
    if (next !== secs) void setPauseBuffer(next);
  };

  return <div className={`ios-settings-row ios-download-row${open ? " is-open" : ""}`}>
    <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
    <div className="min-w-0">
      <div className="text-[14px] text-on">{tr("缓存时长")}</div>
      <div className="text-[12px] text-mut truncate">
        {secs === 0
          ? tr("暂停后一直缓到本集结束")
          : tr("暂停后继续缓存 {0}，够用就停", label)}
      </div>
    </div>
    <Button className="ios-icon-button text-[13px] text-primary shrink-0" aria-expanded={open}
      onClick={() => setOpen(v => !v)}>{open ? tr("收起") : tr("配置")}</Button>
    {open && <div className="ios-download-editor">
      <section className="ios-download-block">
        <div className="ios-download-block-head">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("缓存时长")}</div>
            <div className="text-[12px] text-mut">{tr("播放中按它预读，暂停后继续缓存这么长（播放中不低于 45s）")}</div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 mt-4">
          <div className="min-w-0">
            <div className="text-[13px] text-on">{tr("暂停缓存")}</div>
            <div className="text-[12px] text-mut">
              {secs === 0 ? tr("0 = 不限制，一直缓存完本集") : tr("{0} 后停止缓存", label)}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button aria-label={tr("减少")} className="ios-icon-button text-[16px]" disabled={secs <= 0}
              onClick={() => step(-STEP)}>−</Button>
            <span className="w-16 text-center text-[14px] font-semibold text-on tabular-nums">{label}</span>
            <Button aria-label={tr("增加")} className="ios-icon-button text-[16px]" disabled={secs >= prefs.maxPauseBuffer}
              onClick={() => step(STEP)}>+</Button>
          </div>
        </div>

        <p className="mt-3 text-[12px] text-mut leading-relaxed">
          {tr("默认 {0}s，按 30 秒增减，减到 0 即暂停时不限制。播放中也会按这个时长预读（不低于 45 秒，0 时按 45 秒）；缓存越多，弱网越不容易卡，但也更占流量和内存。", String(DEFAULT_SECS))}
        </p>
        <div className="ios-download-actions">
          <Button variant="secondary" className="min-h-10 px-4 text-[13px]" disabled={secs === DEFAULT_SECS}
            onClick={() => void setPauseBuffer(DEFAULT_SECS)}>{tr("恢复默认")}</Button>
        </div>
      </section>
    </div>}
  </div>;
}