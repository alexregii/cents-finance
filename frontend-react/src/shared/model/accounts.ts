export interface BankChoice {
  token: string;
  bank: string;
  expires_in: number;
  remote: {name: string; ending: string; can_link: boolean}[];
  local: {id: number; name: string}[];
  skipped_currency: number;
  skipped_other: number;
}

export interface Account {
  id: number;
  name: string;
  kind: string;
  kind_display: string;
  balance: number;
  transaction_count?: number;
  opening_balance: number;
  color: string;
  active: boolean;
  bank_link: {
    id: number;
    display_name: string;
    remote_balance: number | null;
    remote_balance_type: string;
    remote_balance_currency: string;
    remote_balance_reference_date: string;
    balance_updated_at: string;
    last_transaction_date: string;
    connection_id: number;
  } | null;
}

export interface Connection {
  id: number;
  bank_name: string;
  bank_country: string;
  status: string;
  status_display: string;
  sync_status: string;
  can_sync?: boolean;
  sync_status_display: string;
  sync_started_at: string;
  sync_started_at_display: string;
  last_attempt_at?: string;
  last_synced_at: string;
  last_synced_at_display: string;
  last_error: string;
  authorized_until: string;
  accounts: Account[];
}
