import {canSyncConnection} from "../../shared/adapters/bankConnection";
import {AlertTriangle, Landmark, Loader2, RefreshCw, Trash2} from "lucide-react";
import {getLocale} from "../../shared/i18n/locale";
import {formatDateTimeShort, formatDate} from "../../format";
import {t, useI18n} from "../../shared/i18n/catalog";
import type {Connection} from "../../shared/model/accounts";
import {Button} from "../../ui/controls/Button";
import type {useBankConnectionSync} from "./useBankConnectionSync";

const attentionSyncStatuses = ["error", "failed", "needs_reconnect", "reconnect_required"];
const attentionStatuses = ["error", "needs_reconnect", "reconnect_required", "disconnected"];

export const bankReconnectDeviceHint = () => t("accounts.reconnectHint");

export const connectionNeedsAttention = (connection: Connection | null | undefined) => Boolean(connection?.last_error)
  || attentionSyncStatuses.includes(connection?.sync_status || "")
  || attentionStatuses.includes(connection?.status || "");

export const connectionConsentWarning = (connection: Connection | null | undefined) => Boolean(
  connection?.authorized_until && new Date(connection.authorized_until).getTime() <= Date.now() + 14 * 86400000,
);

export const connectionNeedsReconnect = (connection: Connection | null | undefined) => Boolean(connection && (
  connectionConsentWarning(connection)
    || ["needs_reconnect", "reconnect_required", "disconnected"].includes(connection.status)
));

export function connectionSyncLabel(connection: Connection, syncing: boolean) {
  if (syncing) return t("accounts.syncing");
  if (connection.status === "disconnected") return t("accounts.statusDisconnected");
  if (!connection.accounts.length) return t("accounts.noLinkedAccounts");
  if (!connection.accounts.some((account) => account.active)) return t("accounts.allLinkedInactive");
  if (["needs_reconnect", "reconnect_required"].includes(connection.status)) return getLocale() === "es" && connection.status_display || t("accounts.needsReconnect");
  if (connection.sync_status === "idle" && !connection.last_synced_at) return t("accounts.noCompletedSyncs");
  if (getLocale() === "en") {
    const status = connection.sync_status === "idle" ? t("accounts.synced")
      : connection.sync_status === "syncing" ? t("accounts.syncing") : t("accounts.syncFailed");
    const date = Date.parse(connection.last_synced_at);
    return Number.isFinite(date) ? [status, formatDateTimeShort(new Date(date))].join(" · ") : status;
  }
  return [connection.sync_status_display, connection.last_synced_at && connection.last_synced_at_display].filter(Boolean).join(" · ");
}

export function ConnectionsAttentionNotice({count}: {count: number}) {
  const {t: tr} = useI18n();
  if (!count) return null;
  return <div className="accounts-attention" role="status">
    <AlertTriangle aria-hidden="true" />
    <div>
      <strong>{count === 1 ? tr("accounts.connAttentionOne") : tr("accounts.connAttentionMany", {count})}</strong>
      <span>{tr("accounts.connAttentionHint")}</span>
    </div>
  </div>;
}

export function BankConnectionRow({connection, label, bank, needsAttention, onReconnect, onDisconnect}: {
  connection: Connection;
  label: string;
  bank: ReturnType<typeof useBankConnectionSync>;
  needsAttention: boolean;
  onReconnect: (id: number) => Promise<void>;
  onDisconnect: (connection: Connection) => void;
}) {
  const {t: tr} = useI18n();
  const {id, accounts} = connection;
  const syncing = bank.isSyncing(connection);
  const reconnect = connectionNeedsReconnect(connection);
  const syncError = bank.errors[id];
  const active = accounts.filter((account) => account.active).length;
  const inactive = accounts.length - active;
  const hintId = `bank-reconnect-hint-${id}`;
  const status = bank.retryNotice(id) || connectionSyncLabel(connection, syncing);

  return <div className={`connection-row${needsAttention || reconnect || syncError ? " needs-attention" : ""}`}>
    <div className="accounts-origin">
      <Landmark aria-hidden="true" />
      <span>{label}<small role={syncing || (!reconnect && !active) ? "status" : undefined}>{status}</small></span>
    </div>
    <div className="connection-main">
      {active > 0 && inactive > 0 && <small>{tr(active === 1 ? "accounts.activeOne" : "accounts.activeMany", {count: active})} · {tr(inactive === 1 ? "accounts.inactivePausedOne" : "accounts.inactivePausedMany", {count: inactive})}</small>}
      {connection.authorized_until && <small>{tr("accounts.authorizedUntil", {date: formatDate(connection.authorized_until)})}</small>}
      {connection.last_error && <small className="field-error">{connection.last_error}</small>}
      {reconnect && <small id={hintId}>{bankReconnectDeviceHint()}</small>}
      <div className="inline-actions">
        {reconnect ? (
          <Button variant="secondary" aria-describedby={hintId} disabled={syncing || bank.reconnectingId !== null} aria-busy={bank.reconnectingId === id || undefined} onClick={() => void bank.reconnect(id, onReconnect)}>
            {tr(bank.reconnectingId === id ? "accounts.openingBank" : "accounts.reconnect")}
          </Button>
        ) : canSyncConnection(connection) && <Button aria-label={tr("accounts.syncNamed", {name: label})} aria-disabled={syncing || undefined} aria-busy={syncing || undefined} onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          void bank.sync(connection, event.currentTarget);
        }}>
          {syncing ? <Loader2 className="spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}{tr("accounts.sync")}
        </Button>}
        {connection.status !== "disconnected" && <Button aria-label={tr("accounts.disconnectNamed", {name: label})} onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          onDisconnect(connection);
        }}><Trash2 aria-hidden="true" />{tr("accounts.disconnect")}</Button>}
      </div>
    </div>
    {syncError && <p className="field-error" role="alert">{syncError}</p>}
  </div>;
}
