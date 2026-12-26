import type {Category} from "./categories";

export type ReviewWarning = "possible-duplicate" | "possible-transfer" | "possibly-independent" | "balance-after-conflicted";

export type ReviewComparison = Readonly<{
  source: "ledger" | "bank" | "csv";
  description: string;
  date: string;
  signed_amount: number;
}>;

// Older cached pages don't carry the decision policy. Only those pages
// need the compatibility paths in the adapters.
export interface ReviewEvidence {
  /** An explicit opt-in reference to a versioned rule match, never a draft category. */
  category_suggestion?: Readonly<{source: "rule"; rule_id: number}> | null;
  reopened_refund?: {id: number; date: string; description: string} | null;
  reopened_split?: {
    transaction_id: number;
    allocations: Array<{category: Category | null; amount: number; position: number}>;
  };
  comparison?: ReviewComparison | null;
  review?: {
    warnings: readonly ReviewWarning[];
    editable_category: boolean;
    requires_category: boolean;
    can_select: boolean;
    can_link_transfer: boolean;
    can_choose_refund: boolean;
  };
}
