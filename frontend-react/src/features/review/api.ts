import {jsonBody, request, type ReadOptions} from "../../shared/api/client";
import type {BankReviewPayload, BankTransferCandidate} from "./types";
import type {BankReviewAction, BankReviewActionInput, BankReviewBulkInput} from "./adapters/reviewAdapterTypes";

export type PendingRuleRow = {source: "bank" | "csv"; id: number; version: string; suggestion?: true};

export const reviewApi = {
  applyReviewRule: (id: number, rows: PendingRuleRow[]) =>
    request<{ok: true; result: {application_id: number; total: number}}>(`/api/category-rules/${id}/review/`, {
      method: "POST", invalidateOnFailure: true, body: jsonBody({rows}),
    }),
  bankReview: (options?: ReadOptions) => request<BankReviewPayload>("/api/bank-review/", {
    ...options, headers: {Prefer: 'include="review"'},
  }),
  bankTransferOptions: (id: number, options?: ReadOptions) =>
    request<{ok: true; candidates: BankTransferCandidate[]}>(`/api/bank-review/${id}/transfer-options/`, {...options, cache: "no-store"}),
  bankReviewAction: (id: number, action: BankReviewAction, input: BankReviewActionInput = {}) =>
    request<{ok: true; message: string; warning?: string; warning_code?: string; removed: number[]}>(`/api/bank-review/${id}/${action}/`, {method: "POST", body: jsonBody(input)}),
  bankReviewBulk: (input: BankReviewBulkInput) =>
    request<{ok: true; message: string; removed: number[]; failed: number[]}>("/api/bank-review/bulk/", {method: "POST", invalidateOnFailure: true, body: jsonBody(input)}),
};
