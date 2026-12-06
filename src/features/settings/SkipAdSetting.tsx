import { useSyncExternalStore } from "react";
import { IBoltF } from "../../shared/ui/icons";
import { Toggle } from "../../shared/ui/ui";
import { tr } from "../../shared/i18n";
import {
  getDownloadPrefs, setAdSkip, subscribeDownloadPrefs,
} from "../../shared/lib/localDownload";

/**
 * 设置 → 播放 → 智能跳过广告。
 *
 * 和「跳过片头」是两回事：片头跳过只是开播后按固定秒数往前跳，不看流本身；
 * 这里按分片特征识别广告——来自别的域名或别的目录、单段时长很短的那一截，
 * 播放时从播放列表里摘掉，下载时直接从队列里剔掉。
 */
export default function SkipAdSetting() {
  const prefs = useSyncExternalStore(subscribeDownloadPrefs, getDownloadPrefs, getDownloadPrefs);
  return (
    <div className="ios-settings-row">
      <span className="ios-setting-icon" aria-hidden="true"><IBoltF size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("智能跳过广告")}</div>
        <div className="text-[12px] text-mut">
          {tr("播放和下载都跳过「换域名或换目录、单段时长很短」的插播分片，与「跳过片头」的固定秒数无关；拿不准的流不动。")}
        </div>
      </div>
      <Toggle desktop on={prefs.adSkip} onChange={(on) => { void setAdSkip(on); }} label={tr("智能跳过广告")} />
    </div>
  );
}