import type {ReviewComparison} from "../../../shared/model/review";
import type {LedgerEntity} from "../../../ui/finance/LedgerItem";
import type {
  ReviewChange,
  ReviewDisplayStatus,
  ReviewHistory,
  ReviewIssue,
  ReviewItem,
  ReviewField,
  ReviewPreparation,
  ReviewDecision,
} from "../../../ui/finance/ReviewItem";
import type {TransactionEditorInput} from "../../../ui/finance/TransactionEditor";
import type {CsvImportBulkRequest, CsvImportMutationPayload} from "../../../shared/model/imports";
import type {ReviewCategoryRuleMatch} from "../types";

export type ReviewAdapterSource = "bank" | "csv";

export type ReviewDraftKind = TransactionEditorInput["kind"];

/** Estado editable de la feature; nunca muta la fila raw ni contiene React. */
export type ReviewDraft = Readonly<Required<TransactionEditorInput> & {
  remember_category: boolean;
  new_category: string;
  new_subcategory: string;
}>;

export type ReviewCapabilities = Readonly<{
  canEditDraft: boolean;
  editableFields: readonly ReviewField[];
  canPersistStandaloneEdit: boolean;
  select: boolean;
  confirm: boolean;
  force: boolean;
  category: boolean;
  skip: boolean;
  transfer: boolean;
  canChooseRefund: boolean;
  canRememberCategory: boolean;
}>;

export type ReviewSuggestion = Readonly<{
  category: LedgerEntity | null;
  confidence: number;
  reason: string;
  modelName?: string;
  status?: string;
}>;

export type ReviewIdentifier = number | string;

export type BankConfirmPayload = Readonly<{
  category: ReviewIdentifier | "";
  refund_for: ReviewIdentifier | "";
  remember_category: boolean;
}>;

export type BankTransferLinkPayload = Readonly<{
  candidate_type: "bank_row" | "transfer_group";
  candidate_id: ReviewIdentifier;
  confirm_fee: boolean;
}>;

export type CsvConfirmPayload = CsvImportMutationPayload;

export type EmptyMutationPayload = Readonly<Record<string, never>>;
export type CsvReviewBulkInput = CsvImportBulkRequest;

export type ReviewPreparedAction =
  | Readonly<{kind: "confirm"; source: "bank"; sourceId: number; input: BankConfirmPayload}>
  | Readonly<{kind: "force"; source: "bank"; sourceId: number; input: BankConfirmPayload}>
  | Readonly<{kind: "confirm"; source: "csv"; sourceId: number; input: CsvConfirmPayload}>
  | Readonly<{kind: "force"; source: "csv"; sourceId: number; input: CsvConfirmPayload}>
  | Readonly<{kind: "category"; source: "csv"; sourceId: number; input: CsvConfirmPayload}>
  | Readonly<{kind: "skip"; source: ReviewAdapterSource; sourceId: number; input?: undefined}>
  | Readonly<{kind: "transfer"; source: "bank"; sourceId: number; input: EmptyMutationPayload}>;

export type BankReviewAction = "confirm" | "force" | "transfer" | "skip";
export type BankReviewActionInput = BankConfirmPayload | BankTransferLinkPayload | EmptyMutationPayload;
export type ReviewSelectionInput = Extract<CsvReviewBulkInput, {action: "confirm" | "skip"}>;
export type BankReviewBulkInput =
  | Readonly<{action: "import_safe"; rows: readonly number[]}>
  | ReviewSelectionInput;

export type ReviewSubmission =
  | Exclude<ReviewPreparedAction, {kind: "transfer"}>
  | Readonly<{source: "bank"; sourceId: number; kind: "transfer"; input: BankTransferLinkPayload}>
  | Readonly<{source: "bank"; bulk: BankReviewBulkInput}>
  | Readonly<{source: "csv"; batchId: number; bulk: CsvReviewBulkInput}>;

/** Frontera preparada que la orquestación de la feature puede entregar a src/ui. */
export type PreparedReview = Readonly<{
  source: ReviewAdapterSource;
  sourceId: number;
  contextAccountId?: number;
  contextBatchId?: number | null;
  comparison?: ReviewComparison;
  categoryRuleMatches?: readonly ReviewCategoryRuleMatch[];
  savedCategory?: {id: number; display_name: string} | null;
  draftIsDirty: boolean;
  item: ReviewItem;
  draft: ReviewDraft;
  history: ReviewHistory;
  preparation: ReviewPreparation;
  decision: ReviewDecision;
  changes: readonly ReviewChange[];
  issues: readonly ReviewIssue[];
  blockingIssues: readonly ReviewIssue[];
  attentionIssues: readonly ReviewIssue[];
  suggestion?: ReviewSuggestion;
  preservedAllocationLabels?: readonly string[];
  preservedRefundDescription?: string;
  capabilities: ReviewCapabilities;
  editorInput: TransactionEditorInput;
  actions: {readonly [Action in ReviewPreparedAction as Action["kind"]]?: Action};
  displayStatus: ReviewDisplayStatus;
}>;
