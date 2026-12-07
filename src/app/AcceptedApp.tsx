import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import App from "./App";
import { api, isMobile, platform, type SubscriptionPreview, type SubscriptionSiteInput } from "../shared/api/api";
import { formatSourceImportError } from "../shared/api/errorFormat";
import { exitApp } from "../shared/lib/appLifecycle";
import { runBack, subscribeNativeBack, syncOhosBackIntercept, useHasBackConsumer } from "../shared/lib/back";
import { useEdgeSwipeBack } from "../shared/ui/hooks/useEdgeSwipeBack";
import { usePendingDeepLink } from "../shared/lib/deepLink";
import { usePendingSourceFile, type PendingSourceFile } from "../shared/lib/sourceFileImport";
import { AppProvider, useStore } from "../shared/model/store";
import { checkAppUpdateInBackground, useAppUpdateDialog } from "../shared/model/appUpdater";
import { watchUpdateChecks } from "../shared/lib/updateSchedule";
import { tr, useLocale } from "../shared/i18n";
import { Button } from "../shared/ui/ios/controls";
import { Modal, ToastHost } from "../shared/ui/ui";
import ErrorBoundary from "../shared/ui/ErrorBoundary";
import QuickLanguageBar from "../shared/ui/QuickLanguageBar";
import { initAutoLine } from "../shared/network/autoLine";
import GateTitleBar from "./shell/GateTitleBar";
import ResizeHandles from "./shell/ResizeHandles";

const Settings = lazy(() => import("../features/settings/Settings"));
const SourceOnboarding = lazy(() => import("./startup/SourceOnboarding"));
const SubscriptionPicker = lazy(() => import("../features/settings/SubscriptionPicker"));
const UpdateDialogHost = lazy(() => import("../features/settings/UpdateDialog"));
const OledBurnInGuard = lazy(() => import("../shared/ui/OledBurnInGuard"));

const supportsCssMax = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("top", "max(1px, 2px)");
function preSourceShellStyle(): CSSProperties | undefined {
  if (!isMobile) return undefined;
  const minBottom = platform === "android" ? "24px" : "16px";
  return (supportsCssMax
    ? {
        "--sat": "max(var(--native-sat, 0px), env(safe-area-inset-top, 0px), 12px)",
        "--sab": `max(var(--native-sab, 0px), env(safe-area-inset-bottom, 0px), ${minBottom})`,
        "--sal": "max(var(--native-sal, 0px), env(safe-area-inset-left, 0px))",
        "--sar": "max(var(--native-sar, 0px), env(safe-area-inset-right, 0px))",
      }
    : {
        "--sat": "var(--native-sat, 12px)",
        "--sab": `var(--native-sab, ${minBottom})`,
        "--sal": "var(--native-sal, 0px)",
        "--sar": "var(--native-sar, 0px)",
      }) as CSSProperties;
}

type ImportRequest = { kind: "link"; input: string } | { kind: "file"; file: PendingSourceFile };

function DeepLinkImportPrompt({ onImported }: { onImported: () => void }) {
  const [link, clearLink] = usePendingDeepLink();
  const [file, clearFile] = usePendingSourceFile();
  const [request, setRequest] = useState<ImportRequest | null>(null);
  useEffect(() => {
    if (request) return;
    if (link) setRequest({ kind: "link", input: link });
    else if (file) setRequest({ kind: "file", file });
  }, [request, link, file]);
  if (!request) return null;
  const clear = () => {
    if (request.kind === "file") clearFile(request.file.id);
    else clearLink();
    setRequest(null);
  };
  return <SourceImportPrompt
    key={request.kind === "file" ? `file:${request.file.id}` : `link:${request.input}`}
    input={request.kind === "file" ? request.file.input : request.input}
    file={request.kind === "file" ? request.file : undefined}
    onClose={clear} onImported={onImported}
  />;
}

function SourceImportPrompt({ input, file, onClose, onImported }: {
  input: string;
  file?: PendingSourceFile;
  onClose: () => void;
  onImported: () => void;
}) {
  const { toast } = useStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [subscription, setSubscription] = useState<SubscriptionPreview | null>(null);
  const busyRef = useRef(false);
  const autoStartedRef = useRef(false);

  const readError = !file?.error ? "" : file.error === "too_large"
    ? tr("视频源文件超出大小上限（最大 512 KB）")
    : file.error === "empty" ? tr("视频源文件为空")
    : file.error === "invalid_json" ? tr("文件不是有效的 JSON 视频源或订阅")
    : tr("读取文件失败");
  const autoFile = Boolean(file && !readError && input);
  const close = useCallback(() => {
    setSubscription(null);
    setError("");
    onClose();
  }, [onClose]);
  const confirmImport = useCallback(async () => {
    if (busyRef.current || readError || !input) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceResolveImport(input, true);
      if (res.kind === "subscription") {
        setSubscription(res.preview);
        return;
      }
      close();
      window.dispatchEvent(new CustomEvent("hg:line-changed"));
      window.dispatchEvent(new CustomEvent("hg:source-changed"));
      toast(tr("已导入 {0} v{1}", res.summary.name, res.summary.version), "ok");
      onImported();
    } catch (e) {
      setError(formatSourceImportError(e).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [readError, input, close, toast, onImported]);
  useEffect(() => {
    if (!autoFile || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void confirmImport();
  }, [autoFile, confirmImport]);
  const confirmSubscription = async (items: SubscriptionSiteInput[]) => {
    if (busyRef.current || !items.length) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceImportSubscription(items, true);
      if (!res.imported.length) {
        // 全部失败：留在订阅清单并展示失败原因，便于调整勾选后重试。
        setError(res.failed.length > 0
          ? tr("{0} 个站点导入失败：{1}", res.failed.length, res.failed.map((f) => `${f.name}（${f.error}）`).join("；"))
          : tr("失败"));
        return;
      }
      close();
      window.dispatchEvent(new CustomEvent("hg:line-changed"));
      window.dispatchEvent(new CustomEvent("hg:source-changed"));
      toast(
        res.failed.length > 0
          ? tr("已导入 {0} 个视频源（{1} 个失败）", res.imported.length, res.failed.length)
          : tr("已导入 {0} 个视频源", res.imported.length),
        res.failed.length > 0 ? "info" : "ok",
      );
      onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e || tr("失败")));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (autoFile && !subscription && !error) return null;

  return (
    <Modal open onClose={() => { if (!busy) close(); }} label={tr("导入视频源")} width={subscription ? 480 : 420}>
      <div className="p-4 space-y-3">
        {subscription ? (
          <>
            {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
            <Suspense fallback={null}>
              <SubscriptionPicker
                preview={subscription}
                busy={busy}
                onCancel={() => {
                  if (file) close();
                  else {
                    setSubscription(null);
                    setError("");
                  }
                }}
                onConfirm={confirmSubscription}
              />
            </Suspense>
          </>
        ) : (
          <>
            <div className="text-[15px] font-bold text-on">{tr("导入视频源")}</div>
            <div className="p-2.5 rounded-(--r-sm) bg-s3 text-[12px] text-on font-mono break-all max-h-28 overflow-y-auto">
              {file ? file.name : input}
            </div>
            {readError && <p role="alert" className="text-[12px] text-danger break-words">{readError}</p>}
            {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
            <div className="flex gap-2">
              <Button disabled={busy} onClick={close} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-on pressable">{file ? tr("关闭") : tr("取消")}</Button>
              {(!file || (!readError && !!input)) && (
                <Button disabled={busy || !!readError || !input} onClick={() => void confirmImport()} className="flex-1 h-9 rounded-(--r-ctl) brand-grad text-[13px] font-semibold text-on-primary pressable disabled:opacity-50">
                  {busy ? tr("导入中…") : file ? tr("重试") : tr("导入")}
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function LazyUpdateDialogHost() {
  const open = useAppUpdateDialog() !== null;
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <UpdateDialogHost />
    </Suspense>
  );
}

function SourceGate() {
  useLocale();
  const { sourceState, activeSource, refreshSourceState, oledGuard, updateEnabled, autoCheckUpdate } = useStore();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [wide, setWide] = useState(() => window.innerWidth >= 860);
  const updateDialogOpen = useAppUpdateDialog() !== null;
  const [pendingDeepLink] = usePendingDeepLink();
  const [pendingSourceFile] = usePendingSourceFile();

  // 「版本更新」总开关关掉后彻底停查；「自动检查更新」只控制启动与后台轮询，仍保留手动检查。
  useEffect(() => {
    if (!updateEnabled || !autoCheckUpdate) return;
    return watchUpdateChecks(checkAppUpdateInBackground);
  }, [updateEnabled, autoCheckUpdate]);

  useEffect(() => {
    const onResize = () => setWide(window.innerWidth >= 860);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const readyForApp =
    sourceState === "unsupported" ||
    (sourceState !== null && Boolean(sourceState.activeSourceId));
  const showPreSource = sourceState !== null && sourceState !== "unsupported" && (!readyForApp || settingsOpen);

  useEffect(() => {
    if (readyForApp && (sourceState === "unsupported" || activeSource?.capabilities.lines)) {
      initAutoLine();
    }
  }, [readyForApp, sourceState, activeSource?.capabilities.lines]);

  const hasBackConsumer = useHasBackConsumer();
  const settingsLayerRef = useRef<HTMLDivElement>(null);
  const closePreSourceSettings = useCallback(() => {
    setSettingsOpen(false);
    refreshSourceState();
  }, [refreshSourceState]);
  useEdgeSwipeBack(settingsLayerRef, isMobile && showPreSource && settingsOpen, closePreSourceSettings);

  const preSourceBackRef = useRef<() => void>(() => {});
  preSourceBackRef.current = () => {
    if (runBack()) return;
    if (settingsOpen) {
      closePreSourceSettings();
      return;
    }
    if (platform === "android") {
      exitApp().catch(() => {});
    }
  };

  useEffect(() => {
    if (sourceState === null || !showPreSource) return undefined;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) {
        if (e.key === "Escape") t.blur();
        return;
      }
      if (e.key === "Escape") preSourceBackRef.current();
    };
    window.addEventListener("keydown", onKey);
    const unsubNative = subscribeNativeBack(platform, () => preSourceBackRef.current());
    return () => {
      window.removeEventListener("keydown", onKey);
      unsubNative();
    };
  }, [sourceState, showPreSource]);

  useEffect(() => {
    if (sourceState === null || !showPreSource) return;
    syncOhosBackIntercept(platform, hasBackConsumer || settingsOpen);
  }, [sourceState, showPreSource, hasBackConsumer, settingsOpen]);

  if (sourceState === null) return null;
  return (
    <>
      {showPreSource ? (
        <div className={`fixed inset-0 flex flex-col bg-canvas win-root plat-${platform}`} style={preSourceShellStyle()}>
          {!isMobile && <GateTitleBar />}
          <div className="relative flex-1 min-h-0">
            {!readyForApp && (
              <div
                className={`absolute inset-0 ${settingsOpen ? "ios-layer-hidden" : ""}`}
                aria-hidden={settingsOpen || undefined}
                inert={settingsOpen || undefined}
              >
                <Suspense fallback={null}>
                  <SourceOnboarding
                    state={sourceState}
                    onChanged={refreshSourceState}
                    onOpenSettings={() => setSettingsOpen(true)}
                  />
                </Suspense>
              </div>
            )}
            {settingsOpen && (
              <div ref={settingsLayerRef} className="absolute inset-0 bg-bg z-10">
                <Suspense fallback={null}>
                  <Settings wide={wide} onBack={closePreSourceSettings} />
                </Suspense>
              </div>
            )}
          </div>
          <QuickLanguageBar
            surface="launch"
            suppressed={settingsOpen || updateDialogOpen || Boolean(pendingDeepLink || pendingSourceFile)}
          />
          <ToastHost />
          {!isMobile && (platform === "windows" || platform === "linux") && <ResizeHandles />}
        </div>
      ) : (
        <ErrorBoundary name="app-shell" edition="standard">
          <App />
        </ErrorBoundary>
      )}
      <LazyUpdateDialogHost />
      <DeepLinkImportPrompt onImported={refreshSourceState} />
      {oledGuard && (
        <Suspense fallback={null}>
          <OledBurnInGuard enabled />
        </Suspense>
      )}
    </>
  );
}

/** Account restore, line probes and content requests begin only after agreement and source activation. */
export default function AcceptedApp() {
  return <AppProvider><SourceGate /></AppProvider>;
}
