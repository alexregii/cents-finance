import type {ReviewEvidence} from "./review";
import type {Account} from "./accounts";
import type {Category, CategoryRuleMatch} from "./categories";
import type {BasicKind} from "./common";

export type CsvImportMutationPayload = Readonly<{
  category: string | number;
  new_category: string;
  new_subcategory: string;
}>;

export type CsvImportRowActionRequest =
  | Readonly<{action: "confirm" | "force" | "category"; input: CsvImportMutationPayload}>
  | Readonly<{action: "skip"; input: Readonly<Record<string, never>>}>;

export type CsvImportBulkRequest =
  | Readonly<{action: "import_safe"; expected_count?: number}>
  | Readonly<{action: "confirm"; rows: readonly number[]; categories: Readonly<Record<string, string>>}>
  | Readonly<{action: "skip"; rows: readonly number[]}>;

export type CsvColumn = "date" | "description" | "amount" | "debit" | "credit" | "currency" | "value_date";
export interface CsvLayout {
  header: number;
  delimiter: string;
  format: "es-v1" | "fr-v1" | "de-v1" | "profile";
  fields: Record<CsvColumn, number | null> & {invert: boolean};
}

export interface CsvInspection {
  headers: string[];
  layout: CsvLayout;
  suggested_header: number | null;
  currency_locked: boolean;
  mapped: boolean;
  row_count: number;
  blocked: number;
  blanks: number;
  blank_lines: string;
  issues: Record<string, string>;
  debits: string;
  credits: string;
  ambiguous_dates: boolean;
  fees: boolean;
  rows: {row: number; date: string; value_date: string | null; description: string; amount_cents: number}[];
}

export interface CsvImportPreview {
  ok: true;
  destination: string;
  preview_id: string | null;
  clear_period: boolean;
  inspection: CsvInspection;
}

export interface ImportProfile {
  id: number;
  name: string;
  delimiter: string;
  date_format: string;
  date_column: string;
  description_column: string;
  amount_column: string;
  category_column: string;
  subcategory_column: string;
}

export interface ImportBatch {
  id: number;
  filename: string;
  account: Account;
  profile: ImportProfile | null;
  status: string;
  status_display: string;
  created_at: string;
  pending_count: number;
  row_count: number;
}

export interface ImportRow extends ReviewEvidence {
  id: number;
  batch_id: number;
  row_number: number;
  date: string;
  description: string;
  amount: number;
  kind: BasicKind;
  category: Category | null;
  category_choice?: {parent: string; child: string; ids: number[]};
  possible_duplicate: boolean;
  status: string;
  status_display: string;
  transaction_id: number | null;
  category_rule_matches?: CategoryRuleMatch[];
}

export interface ImportPayload {
  profiles: ImportProfile[];
  default_profile_id: number | null;
  batches: ImportBatch[];
  accounts: Account[];
}

export interface ImportRowsPayload {
  batch: ImportBatch;
  count: number;
  page: number;
  num_pages: number;
  has_next: boolean;
  has_previous: boolean;
  results: ImportRow[];
  categories: Category[];
}

export function reviewBatchId(imports: ImportPayload, requested?: number, current?: number) {
  if (requested === undefined) return current ?? imports.batches.find((batch) => batch.pending_count > 0)?.id ?? imports.batches[0]?.id;
  const pending = imports.batches.filter((batch) => batch.pending_count > 0);
  return (pending.find((batch) => batch.id === requested) ?? pending[0])?.id ?? current ?? imports.batches[0]?.id;
}
