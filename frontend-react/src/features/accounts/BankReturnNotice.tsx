import {type MouseEventHandler, useLayoutEffect, useRef, useState} from "react";
import {FileUp, Loader2, RefreshCw} from "lucide-react";
import {canSyncConnection} from "../../shared/adapters/bankConnection";
import {useI18n} from "../../shared/i18n/catalog";
import type {Connection} from "../../shared/model/accounts";
import {Button, TextButton} from "../../ui/controls/Button";
import {connectionNeedsReconnect} from "./connectionStatus";
import type {useBankConnectionSync} from "./useBankConnectionSync";

const failures = ["queue_failed", "cancelled", "invalid", "empty", "currency", "unidentified", "duplicate", "changed", "failed"] as const;
const counters = ["bank_linked", "bank_skipped_currency", "bank_skipped_other"];
const signals = ["bank_notice", "bank_result", "bank_message"];
const fields = [...signals, ...counters];
const legacyQueueFailure = "La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo.";

function single(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function readCounts(params: URLSearchParams) {
  const [linked, currency, other] = counters.map(name => {
    const raw = single(params, name);
    return raw && /^(0|[1-9]\d{0,3})$/.test(raw) ? Number(raw) : NaN;
  });
  const total = linked + currency + other;
  if (linked > 0 && total <= 9999) return {linked, currency, other, total};
}

type BankReturn = {
  result: "connected" | "reconnected" | typeof failures[number];
  counts?: ReturnType<typeof readCounts>;
};

export const hasBankReturn = (params: URLSearchParams) => signals.some(name => params.has(name));

function readBankReturn(): BankReturn | undefined {
  const params = new URLSearchParams(window.location.search);
  if (!hasBankReturn(params)) return;
  const notice = single(params, "bank_notice");
  const result = single(params, "bank_result");
  const legacy = !params.has("bank_result");
  if ((notice === "connected" || notice === "reconnected") && (legacy || result === notice)) {
    return {result: notice, counts: legacy ? undefined : readCounts(params)};
  }
  if (notice === "error") {
    if (legacy && single(params, "bank_message") === legacyQueueFailure) return {result: "queue_failed"};
    return {result: failures.find(code => code === result) ?? "failed"};
  }
  return {result: "failed"};
}

function clearBankReturn() {
  const url = new URL(window.location.href);
  if (!fields.some(name => url.searchParams.has(name))) return;
  for (const name of fields) url.searchParams.delete(name);
  // A normal tab navigation discards unrelated query parameters.
  window.history.replaceState(window.history.state, "", url);
}

export function BankReturnNotice({connections, bank, onReview, onImport, onAddAccount}: {
  connections: Connection[];
  bank: ReturnType<typeof useBankConnectionSync>;
  onReview: () => void;
  onImport: () => void;
  onAddAccount?: MouseEventHandler<HTMLButtonElement>;
}) {
  const {t} = useI18n();
  const [outcome] = useState(readBankReturn);
  const message = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    clearBankReturn();
    message.current?.focus();
  }, []);
  if (!outcome) return null;
  const {result, counts} = outcome;
  const success = result === "connected" || result === "reconnected";
  const missing = success || ["empty", "currency", "unidentified", "changed", "failed"].includes(result);
  // The return deliberately has no connection ID. Never guess which bank to sync.
  const only = result === "queue_failed" && connections.length === 1 ? connections[0] : null;
  const retry = only && canSyncConnection(only) && !connectionNeedsReconnect(only) ? only : null;
  const syncing = retry && bank.isSyncing(retry);
  return <div className="message accounts-return">
    <div role={success ? "status" : "alert"} ref={message} tabIndex={-1}>
      <strong>{t(`accounts.return.${result}`)}</strong>
      {counts && <p>{t("accounts.return.linked", counts)}</p>}
      {counts && counts.currency > 0 && <p>{t("accounts.return.skippedCurrency", {count: counts.currency})}</p>}
      {counts && counts.other > 0 && <p>{t("accounts.return.skippedOther", {count: counts.other})}</p>}
      {missing && <p>{t("accounts.return.missing")}</p>}
      {missing && onAddAccount && <p>{t("review.noActiveAccountsImport")}</p>}
    </div>
    <div className="inline-actions">
      {retry && <Button variant="secondary" aria-disabled={syncing || undefined} aria-busy={syncing || undefined}
        onClick={event => {
          if (syncing) return;
          onReview();
          void bank.sync(retry, event.currentTarget);
        }}>
        {syncing ? <Loader2 className="spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
        {t(syncing ? "accounts.syncing" : "accounts.retrySync")} · {retry.bank_name}
      </Button>}
      {missing && onAddAccount
        ? <TextButton aria-haspopup="dialog" onClick={onAddAccount}>{t("accounts.newManualAccount")}</TextButton>
        : !retry && result !== "connected" && <TextButton onClick={onReview}>{t("dashboard.queue.bankConnection")}</TextButton>}
      {missing && <Button variant="secondary" onClick={onImport}><FileUp aria-hidden="true" />{t("accounts.return.csv")}</Button>}
    </div>
  </div>;
}
