import {ApiError} from "../../shared/api/client";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useCallback, useEffect, useRef, useState, type MouseEvent} from "react";
import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import {ArchiveRestore, CheckCircle2, CircleAlert, Download, HardDriveDownload} from "lucide-react";
import {settingsApi as api, type RecoveryPayload, type ScheduledBackupStatus} from "./api";
import {ErrorBanner, SectionHeader} from "../../shared/components/ui";
import {Button, ButtonLink} from "../../ui/controls/Button";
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
      action: t("settings.recovery.scheduleStaleAction"),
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
  const [creatingBackup, runBackup] = useAsyncAction();
  const [failure, setFailure] = useState<"settings.recovery.createError" | "api.backup_attachment">();
  const statusRef = useRef<HTMLDivElement>(null);

  const loading = checking || (!report && !loadFailed);
  const retrying = checking && loadFailed;
  const loadState = loading ? "loading" : loadFailed ? "error" : "ready";
  const loadError = loadFailed ? tr("settings.recovery.errorQuery") : "";
  const backupError = failure ? tr(failure) : "";

  const refresh = useCallback((trigger?: HTMLButtonElement) => runCheck(async () => {
    try {
      publish({report: await api.recovery()});
      if (trigger === document.activeElement) statusRef.current?.focus({preventScroll: true});
    } catch {
      publish({error: true});
    }
  }), [runCheck]);

  useEffect(() => {void refresh();}, [refresh]);

  const createBackup = () => runBackup(async () => {
    setFailure(undefined);
    try {
      publish({report: await api.createBackup()});
    } catch (error) {
      setFailure(error instanceof ApiError && error.code === "backup_attachment" ? "api.backup_attachment" : "settings.recovery.createError");
    }
  });

  const backup = report?.latest_backup;
  const scheduledStatus = report?.backup_status;
  const backupStatus = scheduledStatus ? backupStatusCopy(scheduledStatus) : null;
  const backupAttention = !!scheduledStatus && (scheduledStatus.worker !== "healthy" || scheduledStatus.schedule !== "healthy");
  const StatusIcon = loadState === "ready" ? backupAttention ? CircleAlert : CheckCircle2 : HardDriveDownload;
  return <section className="recovery-panel">
    <SectionHeader title={tr("settings.recovery.title")} />
    {report?.demo_mode ? <p>{tr("demo.banner")}</p> : <div ref={statusRef} className="recovery-status" data-attention={backupAttention ? "true" : "false"} role="status" tabIndex={-1} aria-live="polite" aria-busy={loadState === "loading" || undefined}>
      <StatusIcon aria-hidden="true" />
      <div>
        <strong>{loadState === "loading" ? tr("settings.recovery.loadingTitle") : loadState === "error" ? loadError : backupStatus?.title ?? tr("settings.recovery.unknownTitle")}</strong>
        <span>{loadState === "loading" ? tr("settings.recovery.loadingDetail") : loadState === "error" ? tr("settings.recovery.errorDetail") : backupStatus?.detail ?? tr("settings.recovery.unknownDetail")}</span>
        {loadState === "ready" && backupStatus?.action ? <span className="recovery-status__action">{backupStatus.action}</span> : null}
        {loadState === "ready" ? <span>{backup ? tr("settings.recovery.latestFile", {date: formatDateTime(new Date(backup.created_at)), size: bytes(backup.size), name: backup.name}) : tr("settings.recovery.noFiles")}</span> : null}
      </div>
    </div>}
    <RecoveryAlert message={loadError} reduceMotion={reduceMotion} />
    {loadFailed && <Button variant="secondary" {...actionProps(refresh, creatingBackup, retrying)}>
      {tr(retrying ? "settings.recovery.loadingTitle" : "settings.recovery.retryQuery")}
    </Button>}
    <div className="recovery-actions">
      {report && !report.demo_mode && <Button variant="secondary" disabled={loading} {...actionProps(createBackup, false, creatingBackup)}>
        <ArchiveRestore aria-hidden="true" /> {tr(creatingBackup ? "settings.recovery.creatingBackup" : "settings.recovery.createBackup")}
      </Button>}
      <ButtonLink variant="secondary" href="/exportar/excel/"><Download aria-hidden="true" /> {tr("settings.recovery.exportExcel")}</ButtonLink>
      <ButtonLink variant="secondary" href="/api/recovery/export/"><Download aria-hidden="true" /> {tr("settings.recovery.exportPortable")}</ButtonLink>
    </div>
    <RecoveryAlert message={backupError} reduceMotion={reduceMotion} />
  </section>;
}
