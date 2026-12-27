import type {Account, Connection} from "../model/accounts";

// Cached snapshots from earlier releases predate the server capability.
export function canSyncConnection(connection: Connection) {
  return connection.can_sync ?? (["authorized", "linked", "connected"].includes(connection.status) &&
    connection.accounts.some((account) => account.active));
}

type BankLink = NonNullable<Account["bank_link"]>;

export const hasBankBalance = (link: BankLink) => link.remote_balance != null && !!link.remote_balance_type
  && link.remote_balance_currency === "EUR" && Number.isFinite(Date.parse(link.balance_updated_at));

// A successful movements request can leave an older balance untouched.
export function balanceFromAttempt(link: BankLink, connection: Connection | null) {
  const attempt = connection?.last_attempt_at || connection?.sync_started_at;
  return !!attempt && hasBankBalance(link) && Date.parse(link.balance_updated_at) >= Date.parse(attempt);
}

export function bankGap(account: Account, connection: Connection, now = Date.now()) {
  const link = account.bank_link;
  if (!account.active || !link || connection.status === "disconnected" || connection.sync_status === "syncing") return;
  if (connection.status === "needs_reconnect") return "accounts.needsReconnect";
  if (connection.last_error || connection.sync_status !== "idle") return "accounts.syncFailed";
  const age = now - Date.parse(connection.last_synced_at);
  if (!(age >= -5 * 60_000 && age < 23 * 3600000) || !link.last_transaction_date
    || link.last_transaction_date < (connection.last_attempt_at ?? "").slice(0, 10)) return "accounts.checkMovements";
  if (!balanceFromAttempt(link, connection)) return "accounts.unconfirmedBalance";
}
