import {useCallback, useEffect, useState, type ReactNode} from "react";
import {Activity, AlertTriangle, CheckCircle2, CircleHelp, Clock3} from "lucide-react";
import {SectionHeader} from "../../shared/components/ui";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {bankGap} from "../../shared/adapters/bankConnection";
import type {Connection} from "../../shared/model/accounts";
import {Button} from "../../ui/controls/Button";
import {settingsApi} from "./api";
import {t, useI18n} from "../../shared/i18n/catalog";

import {getLocale} from "../../shared/i18n/locale";
import {formatBankTime} from "../../format";

const icons = {
  available: CheckCircle2, current: CheckCircle2, checking: Activity,
  unavailable: AlertTriangle, attention: AlertTriangle, neutral: CircleHelp, missing: Clock3,
};
type Signal = {state: keyof typeof icons; title: string; detail: string; busy?: boolean};

function bankingFreshness(connections: Connection[]): Signal {
  const active = connections.filter((item) => item.status !== "disconnected");
  if (!active.length) return {state: "neutral", title: t("settings.status.bankNoneTitle"), detail: t("settings.status.bankNoneDetail")};

  let latest: Connection | undefined;
  let lastTime = -Infinity;
  let attention = 0;
  for (const item of active) {
    if (item.last_error || item.status === "needs_reconnect" || item.sync_status === "error"
      || item.accounts.some(account => bankGap(account, item))) attention++;
    const time = Date.parse(item.last_synced_at);
    if (time > lastTime) {
      latest = item;
      lastTime = time;
    }
  }
  const lastSync = latest && getLocale() !== "es" ? formatBankTime(latest.last_synced_at) : latest?.last_synced_at_display ?? "";
  if (attention) return {
    state: "attention",
    title: attention === 1 ? t("settings.status.bankAttentionOne") : t("settings.status.bankAttentionMany", {count: attention}),
    detail: latest ? t("settings.status.bankAttentionDetail", {date: lastSync}) : t("settings.status.bankAttentionNoSync"),
  };
  if (active.some((item) => item.sync_status === "syncing")) return {
    state: "checking", title: t("settings.status.bankSyncingTitle"),
    detail: latest ? t("settings.status.bankSyncingDetail", {date: lastSync}) : t("settings.status.bankSyncingFirst"),
  };
  return latest
    ? {state: "current", title: t("settings.status.bankCurrentTitle"), detail: lastSync}
    : {state: "missing", title: t("settings.status.bankMissingTitle"), detail: t("settings.status.bankMissingDetail")};
}

function statusRow(label: string, {state, title, detail, busy}: Signal, action?: ReactNode) {
  const Icon = icons[state];
  return <div className="settings-operational-status__row" data-state={state} role="status" aria-live="polite"
    tabIndex={-1} aria-busy={busy || undefined}>
    <Icon aria-hidden="true" />
    <div className="settings-operational-status__body">
      <strong>{label}</strong>
      <span>{title}</span>
      <small>{detail}</small>
    </div>
    {action}
  </div>;
}

export function OperationalStatusPanel({connections}: {connections: Connection[]}) {
  const {t: tr} = useI18n();
  const [available, setAvailable] = useState<boolean>();
  const [checking, run] = useAsyncAction();
  const checkHttp = useCallback((trigger?: HTMLButtonElement) => run(async () => {
    trigger?.focus({preventScroll: true});
    const result = await settingsApi.runtimeHealth().catch(() => null);
    const ok = result?.status === "ok";
    if (ok && trigger === document.activeElement) trigger?.closest<HTMLElement>('[role="status"]')?.focus({preventScroll: true});
    setAvailable(ok);
  }), [run]);
  useEffect(() => {void checkHttp();}, [checkHttp]);

  const state = checking || available === undefined ? "checking" : available ? "available" : "unavailable";
  const httpCopy = state === "checking"
    ? {title: tr("settings.status.httpCheckingTitle"), detail: tr("settings.status.httpCheckingDetail")}
    : state === "available"
      ? {title: tr("settings.status.httpAvailableTitle"), detail: tr("settings.status.httpAvailableDetail")}
      : {title: tr("settings.status.httpUnavailableTitle"), detail: tr("settings.status.httpUnavailableDetail")};
  return <section className="settings-operational-status" aria-label={tr("settings.status.ariaLabel")}>
    <SectionHeader title={tr("settings.status.title")} />
    <div className="settings-operational-status__list">
      {statusRow(tr("settings.status.connectionLabel"), {state, ...httpCopy, busy: state === "checking"}, available === false && (
        <Button variant="secondary" aria-disabled={checking || undefined} aria-busy={checking || undefined}
          onClick={(event) => void checkHttp(event.currentTarget)}>{tr("settings.status.retryCheck")}</Button>
      ))}
      {statusRow(tr("settings.status.bankLabel"), bankingFreshness(connections))}
    </div>
  </section>;
}
