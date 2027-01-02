import {ApiError} from "../../shared/api/client";
import {useAsyncAction, useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent} from "react";
import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import {ArchiveRestore, CheckCircle2, CircleAlert, Download, HardDriveDownload} from "lucide-react";
import {settingsApi as api, type RecoveryPayload, type ScheduledBackupStatus} from "./api";
import {ErrorBanner, SectionHeader} from "../../shared/components/ui";
import {Button, TextButton, TextLink} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {motionEase} from "../../shared/lib/motion";
import {formatDateTime} from "../../format";
import {t, useI18n} from "../../shared/i18n/catalog";

const bytes = (value: number) => value < 1024 * 1024 ? `${Math.ceil(value / 1024)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`;

function formatBackupDate(value: string | null) {
  if (!value) return t("common.noRecord");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? t("common.unknownDate") : formatDateTime(date);
}

function backupStatusCopy(status: ScheduledBackupStatus) {
  const lastSuccess = formatBackupDate(status.last_success_at);
  if (status.worker === "stale") {
    const scheduleDetail = status.schedule === "failed"
      ? t("settings.recovery.lastAttemptFailed", {date: formatBackupDate(status.last_failure_at)})
      : status.schedule === "missing"
        ? t("settings.recovery.noScheduledYet")
        : t("settings.recovery.lastScheduled", {date: lastSuccess});
    return {
      title: t("settings.recovery.workerStaleTitle"),
      detail: t("settings.recovery.workerStaleDetail", {heartbeat: formatBackupDate(status.heartbeat_at), schedule: scheduleDetail}),
      action: t("settings.recovery.workerStaleAction"),
    };
  }
  if (status.schedule === "failed") {
    return {
      title: t("settings.recovery.scheduleFailedTitle"),
      detail: t("settings.recovery.scheduleFailedDetail", {failure: formatBackupDate(status.last_failure_at), success: lastSuccess}),
      action: t("settings.recovery.scheduleFailedAction"),
    };
  }
  if (status.schedule === "missing") {
    return {
      title: t("settings.recovery.scheduleMissingTitle"),
      detail: t("settings.recovery.scheduleMissingDetail"),
      action: t("settings.recovery.scheduleMissingAction"),
    };
  }
  if (status.schedule === "stale") {
    return {
      title: t("settings.recovery.scheduleStaleTitle"),
      detail: t("settings.recovery.scheduleStaleDetail", {date: lastSuccess}),
      action: t("settings.recovery.workerStaleAction"),
    };
  }
  return {
    title: t("settings.recovery.healthyTitle"),
    detail: t("settings.recovery.lastScheduled", {date: lastSuccess}),
    action: "",
  };
}

function RecoveryAlert({message, reduceMotion}: {message: string; reduceMotion: boolean | null}) {
  return <AnimatePresence initial={false}>
    {message ? <motion.div
      key={message}
      className="top-gap-small"
      initial={reduceMotion ? false : {height: 0, opacity: 0, y: -2}}
      animate={{height: "auto", opacity: 1, y: 0}}
      exit={reduceMotion ? {height: 0, opacity: 0} : {height: 0, opacity: 0, y: -2}}
      transition={reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase}}
      style={{overflow: "hidden"}}
    ><ErrorBanner message={message} /></motion.div> : null}
  </AnimatePresence>;
}

type Snapshot = {report?: RecoveryPayload; error?: boolean};

// Keep the pending trigger focusable, including on browsers that don't focus pointer clicks.
function actionProps(action: (trigger: HTMLButtonElement) => void, blocked: boolean, pending = false) {
  return {
    "aria-disabled": blocked || pending || undefined,
    "aria-busy": pending || undefined,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (blocked || pending) return;
      event.currentTarget.focus({preventScroll: true});
      action(event.currentTarget);
    },
  };
}

export function RecoveryPanel() {
  const {t: tr} = useI18n();
  const reduceMotion = useReducedMotion();
  const [{report, error: loadFailed = false}, publish] = useState<Snapshot>({});
  const [checking, runCheck] = useAsyncAction();
  const [retryHeight, setRetryHeight] = useState<number>();
  const [pending, runBackup] = useNamedAction<"server" | "download" | null>(null);
  const [failure, setFailure] = useState<"settings.recovery.createError" | "settings.recovery.downloadError" | "api.backup_attachment">();
  const [showGuide, setShowGuide] = useState(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);

  const loading = checking || (!report && !loadFailed);
  const retrying = checking && loadFailed;
  const loadState = loading ? "loading" : loadFailed ? "error" : "ready";
  const queryError = loadState === "error";
  const backupError = failure ? tr(failure) : "";

  const refresh = useCallback((trigger?: HTMLButtonElement) => runCheck(async () => {
    // Keep the retry button in place while the shorter progress message is shown.
    if (trigger) setRetryHeight(statusRef.current?.getBoundingClientRect().height);
    try {
      publish({report: await api.recovery()});
      if (trigger === document.activeElement) statusRef.current?.focus({preventScroll: true});
    } catch {
      publish({error: true});
    }
  }), [runCheck]);

  useEffect(() => {void refresh();}, [refresh]);

  useLayoutEffect(() => {
    const active = document.activeElement;
    const status = statusRef.current;
    if (!active || !status?.parentElement?.contains(active)) return;
    if (active !== status && active !== retryRef.current) {
      active.scrollIntoView?.({block: "nearest", behavior: "instant"});
      return;
    }
    const title = status.querySelector("strong");
    const top = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    if (title && title.getBoundingClientRect().top < top) {
      // A second failure can push the explanation above the focused retry button.
      status.focus({preventScroll: true});
      title.scrollIntoView?.({block: "start", behavior: "instant"});
    } else {
      (active === status ? title : active)?.scrollIntoView?.({block: "nearest", behavior: "instant"});
    }
  }, [loadState]);

  const createBackup = (target: "server" | "download") => runBackup(target, async () => {
    setFailure(undefined);
    try {
      if (target === "server") {
        publish({report: await api.createBackup()});
        return;
      }
      const file = await api.downloadBackup();
      const link = document.createElement("a");
      const url = URL.createObjectURL(file);
      link.href = url;
      link.download = `cents-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}Z.zip`;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    } catch (error) {
      setFailure(error instanceof ApiError && error.code === "backup_attachment" ? "api.backup_attachment"
        : target === "server" ? "settings.recovery.createError" : "settings.recovery.downloadError");
    }
  });

  const canDownload = report?.can_download && !report.demo_mode;
  const backup = report?.latest_backup;
  const scheduledStatus = report?.backup_status;
  const backupStatus = scheduledStatus ? backupStatusCopy(scheduledStatus) : null;
  const backupAttention = queryError || (!!scheduledStatus && (scheduledStatus.worker !== "healthy" || scheduledStatus.schedule !== "healthy"));
  const StatusIcon = loading ? HardDriveDownload : backupAttention ? CircleAlert : CheckCircle2;
  return <section className="recovery-panel">
    <SectionHeader title={tr("settings.recovery.title")} />
    {report?.demo_mode ? <p>{tr("demo.banner")}</p> : <div ref={statusRef} className="recovery-status" data-attention={backupAttention ? "true" : "false"}
      role={queryError ? "alert" : "status"} tabIndex={-1} aria-busy={loading || undefined}
      style={retrying ? {minHeight: retryHeight} : undefined}>
      <StatusIcon aria-hidden="true" />
      <div>
        {!retrying && <strong>{loading ? tr("settings.recovery.loadingTitle") : queryError ? tr("settings.recovery.errorQuery") : backupStatus?.title ?? tr("settings.recovery.unknownTitle")}</strong>}
        <span>{loading ? tr("settings.recovery.loadingDetail") : queryError ? tr("settings.recovery.errorDetail") : backupStatus?.detail ?? tr("settings.recovery.unknownDetail")}</span>
        {loadState === "ready" && backupStatus?.action ? <span className="recovery-status__action">{backupStatus.action}</span> : null}
        {loadState === "ready" ? <span>{backup ? tr("settings.recovery.latestFile", {date: formatDateTime(new Date(backup.created_at)), size: bytes(backup.size), name: backup.name}) : tr("settings.recovery.noFiles")}</span> : null}
      </div>
    </div>}
    {loadFailed && <Button ref={retryRef} className="top-gap-small" variant="secondary" {...actionProps(refresh, !!pending, retrying)}
      onFocus={event => {
        if (event.currentTarget.matches(":focus-visible")) event.currentTarget.scrollIntoView?.({block: "nearest", behavior: "instant"});
      }}>
      {tr(retrying ? "settings.recovery.loadingTitle" : "settings.recovery.retryQuery")}
    </Button>}
    {report && !report.demo_mode && <>
      <div className="recovery-actions">
        {canDownload && <Button variant="primary" aria-describedby="backup-key" {...actionProps(() => createBackup("download"), pending === "server", pending === "download")}>
          <Download aria-hidden="true" /> {tr(pending === "download" ? "settings.recovery.preparing" : "settings.recovery.download")}
        </Button>}
        <Button variant="secondary" {...actionProps(() => createBackup("server"), pending === "download", pending === "server")}>
          <ArchiveRestore aria-hidden="true" /> {tr(pending === "server" ? "settings.recovery.creatingBackup" : canDownload ? "settings.recovery.saveServer" : "settings.recovery.createBackup")}
        </Button>
      </div>
      <RecoveryAlert message={backupError} reduceMotion={reduceMotion} />
      {canDownload && <div className="recovery-guide">
        <p id="backup-key">{tr("settings.recovery.keyHint")}</p>
        <TextButton onClick={() => setShowGuide(true)} aria-haspopup="dialog">{tr("settings.recovery.howTo")}</TextButton>
        {showGuide && <ActionSheet title={tr("settings.recovery.howTo")} onClose={() => setShowGuide(false)}>
          <div className="recovery-steps">
            <p>{tr("settings.recovery.contents")}</p>
            <p>{tr("settings.recovery.saveKey")}</p>
            <code>{"(set -eC; umask 077; docker compose exec -T app cat /app/keys/storage.key > storage.key)"}</code>
            <p>{tr("settings.recovery.restoreHint")}</p>
            <TextLink target="_blank" rel="noreferrer" href="https://github.com/alexregii/cents-finance/blob/main/docs/operations.md#recover-a-downloaded-backup">{tr("settings.recovery.guide")}</TextLink>
          </div>
        </ActionSheet>}
      </div>}
    </>}
    <div className="recovery-exports">
      <span>{tr("settings.recovery.exports")}</span>
      <TextLink href="/exportar/excel/"><Download aria-hidden="true" /> {tr("settings.recovery.exportExcel")}</TextLink>
      <TextLink href="/api/recovery/export/"><Download aria-hidden="true" /> {tr("settings.recovery.exportPortable")}</TextLink>
    </div>
  </section>;
}
