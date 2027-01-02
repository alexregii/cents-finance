import {useDesktop} from "../../../shared/hooks/useDesktop";
import {useNamedAction} from "../../../shared/hooks/useAsyncAction";
import {useLayoutEffect, useRef, useState} from "react";
import {motion, useReducedMotion} from "motion/react";
import {X} from "lucide-react";
import {dashboardApi as api} from "../api";
import {formatDate, formatMonth} from "../../../format";
import {MoneyAmount} from "../../../ui/finance/MoneyAmount";
import {ErrorBanner, Panel, SectionHeader} from "../../../shared/components/ui";
import {ConfirmDialog} from "../../../shared/components/ConfirmDialog";
import type {DashboardPreferences, DashboardSnapshot} from "../../../shared/model/dashboard";
import {Button, IconButton, TextButton} from "../../../ui/controls/Button";
import {motionEase} from "../../../shared/lib/motion";
import {useI18n} from "../../../shared/i18n/catalog";

export function DashboardSnapshotPanel({
  currentMonth,
  preferences,
  setPreferences,
}: {
  currentMonth: string;
  preferences: DashboardPreferences;
  setPreferences: React.Dispatch<React.SetStateAction<DashboardPreferences>>;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const [error, setError] = useState("");
  const [snapshotMessage, setSnapshotMessage] = useState("");
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [action, execute] = useNamedAction<"save" | "load" | null>(null);
  const saving = action === "save";
  const loadingSnapshot = action === "load";
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const previewOpenerRef = useRef<HTMLElement | null>(null);
  const actionAnchorRef = useRef<{element: HTMLElement; top: number} | null>(null);
  const reduceMotion = useReducedMotion();
  const previewTransition = reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase};
  const snapshotActionPending = saving || loadingSnapshot;
  const replacing = preferences.last_snapshot_month === currentMonth;

  useLayoutEffect(() => {
    const anchor = actionAnchorRef.current;
    if (anchor?.element.isConnected) {
      const offset = anchor.element.getBoundingClientRect().top - anchor.top;
      if (Math.abs(offset) > 0.5) window.scrollBy(0, offset);
    }
    if (!snapshotActionPending) actionAnchorRef.current = null;
  }, [snapshotActionPending]);

  const saveSnapshot = () => execute("save", async () => {
    try {
      setError("");
      setSnapshotMessage("");
      const result = await api.saveDashboardSnapshot();
      previewOpenerRef.current = saveButtonRef.current;
      setSnapshot(result.snapshot);
      setPreferences((current) => ({
        ...current,
        last_snapshot_month: result.snapshot.month,
      }));
      setSnapshotMessage(t(result.replaced ? "dashboard.snapshotReplaced" : "dashboard.snapshotSaved"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("dashboard.snapshotSaveError"));
    }
  });

  const loadSnapshot = (month: string, trigger: HTMLElement) => execute("load", async () => {
    actionAnchorRef.current = {element: trigger, top: trigger.getBoundingClientRect().top};
    setError("");
    setSnapshotMessage("");
    try {
      const result = await api.dashboardSnapshot(month);
      setSnapshot(result.snapshot);
      if (!result.snapshot) setError(t("dashboard.snapshotNotFound"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("dashboard.snapshotLoadError"));
    }
  });

  return (
    <Panel className="snapshot-widget">
      <SectionHeader
        title={desktop ? `${t("dashboard.snapshotTitle")} · ${formatMonth(currentMonth)}` : t("dashboard.snapshotTitle")}
        detail={
          preferences.last_snapshot_month
            ? t("dashboard.snapshotSavedDetail", {month: formatMonth(preferences.last_snapshot_month)})
            : t("dashboard.snapshotNone")
        }
      />
      {desktop && <p className="dashboard-close-explanation">{t("dashboard.snapshotEffect")}</p>}
      <div className="inline-actions">
        <Button
          variant="secondary"
          aria-disabled={snapshotActionPending || undefined}
          aria-busy={snapshotActionPending || undefined}
          onClick={(event) => {
            saveButtonRef.current = event.currentTarget;
            event.currentTarget.focus({preventScroll: true});
            if (snapshotActionPending) return;
            if (preferences.last_snapshot_month) setConfirmReplacement(true);
            else {
              actionAnchorRef.current = {element: event.currentTarget, top: event.currentTarget.getBoundingClientRect().top};
              void saveSnapshot();
            }
          }}
        >
          {t(saving ? "dashboard.snapshotSaving" : "dashboard.snapshotSave")}
        </Button>
        {preferences.last_snapshot_month ? (
          <TextButton
            aria-label={t("dashboard.snapshotView")}
            aria-disabled={snapshotActionPending || undefined}
            aria-busy={loadingSnapshot || undefined}
            onClick={(event) => {
              event.currentTarget.focus({preventScroll: true});
              if (snapshotActionPending) return;
              previewOpenerRef.current = event.currentTarget;
              void loadSnapshot(preferences.last_snapshot_month, event.currentTarget);
            }}
          >
            {t(loadingSnapshot ? "common.loading" : "dashboard.snapshotView")}
          </TextButton>
        ) : null}
      </div>
      {error && <ErrorBanner message={error} />}
      {snapshot ? (
        <motion.div
          className="snapshot-preview"
          role="status"
          initial={reduceMotion ? false : {height: 0, opacity: 0}}
          animate={{height: "auto", opacity: 1}}
          transition={previewTransition}
          style={reduceMotion ? undefined : {overflow: "hidden"}}
        >
          <div>
            <strong>{formatMonth(snapshot.month)}</strong>
            {snapshotMessage && <span>{snapshotMessage}</span>}
            <span>{t("dashboard.snapshotCaptured", {date: formatDate(snapshot.captured_at)})}</span>
          </div>
          <div>
            <span>{t("dashboard.snapshotBalance")}</span>
            <b><MoneyAmount value={snapshot.payload.metrics.total_balance ?? 0} tone="inherit" animated={false} /></b>
          </div>
          <div>
            <span>{t("dashboard.income")}</span>
            <b><MoneyAmount value={snapshot.payload.metrics.income ?? 0} tone="inherit" animated={false} /></b>
          </div>
          <div>
            <span>{t("dashboard.expenses")}</span>
            <b><MoneyAmount value={snapshot.payload.metrics.expense ?? 0} tone="inherit" animated={false} /></b>
          </div>
          <IconButton
            variant="subtle"
            aria-label={t("dashboard.snapshotClose")}
            title={t("dashboard.snapshotClose")}
            onClick={() => {
              const opener = previewOpenerRef.current;
              if (opener?.isConnected) {
                const {top, bottom} = opener.getBoundingClientRect();
                const visible = top >= 0 && bottom <= window.innerHeight;
                opener.focus({preventScroll: visible});
              }
              setSnapshot(null);
            }}
          >
            <X aria-hidden="true" />
          </IconButton>
        </motion.div>
      ) : null}
      {confirmReplacement ? (
        <ConfirmDialog
          title={t(replacing ? "dashboard.snapshotReplaceTitle" : "dashboard.snapshotSaveTitle")}
          description={t("dashboard.snapshotConfirmDesc")}
          confirmLabel={t(replacing ? "dashboard.snapshotReplaceBtn" : "dashboard.snapshotSaveBtn")}
          onConfirm={saveSnapshot}
          onCancel={() => setConfirmReplacement(false)}
        />
      ) : null}
    </Panel>
  );
}
