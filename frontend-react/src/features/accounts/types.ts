import type {Account, Connection} from "../../shared/model/accounts";
import type {Transaction} from "../../shared/model/transactions";

export interface BankDirectory {
  ok: boolean;
  configured: boolean;
  country: string;
  countries: string[];
  banks: Array<{
    name: string;
    country: string;
  }>;
}

export interface AccountDetail {
  account: Account;
  period: {start: string; end: string; income: number; expense: number};
  recent: Transaction[];
  connection: Connection | null;
  bank_daily_reconciliation?: {
    last_booking_date?: string | null;
    has_verified_closes: boolean;
    first_difference: {date: string; bank_balance: number; ledger_balance: number; difference: number} | null;
  } | null;
  latest_reconciliation: ReconciliationSnapshot | null;
}

export interface ReconciliationSnapshot {
  id: number;
  date: string;
  statement_balance: number;
  ledger_balance: number;
  difference: number;
  status: "reconciled" | "difference" | "stale";
  status_display: string;
  created_at: string;
  current_ledger_balance: number;
  ledger_change: number;
  stale: boolean;
  diagnosis: {pending_bank: number; pending_imports: number; possible_duplicates: number};
}
