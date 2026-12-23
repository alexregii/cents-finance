import type {Connection} from "../model/accounts";

// Cached snapshots from earlier releases predate the server capability.
export function canSyncConnection(connection: Connection) {
  return connection.can_sync ?? (["authorized", "linked", "connected"].includes(connection.status) &&
    connection.accounts.some((account) => account.active));
}
