import {importsApi} from "../../shared/api/imports";
import {ApiError} from "../../shared/api/client";
import {getLocale} from "../../shared/i18n/locale";
import {t} from "../../shared/i18n/catalog";
import {reviewApi} from "./api";
import type {BankReviewBulkInput, ReviewSubmission} from "./adapters/reviewAdapterTypes";
import type {ReviewActionFeedback} from "./types";

// Keep the submitted selection explicit. Omitting rows would also import new
// arrivals that were never shown to the person confirming the batch.
async function sendBankBatch(input: BankReviewBulkInput, completed: number[]) {
  const limit = 500;
  if (input.rows.length <= limit) return reviewApi.bankReviewBulk(input);
  const failed: number[] = [];
  for (let start = 0; start < input.rows.length; start += limit) {
    const rows = input.rows.slice(start, start + limit);
    const part = await reviewApi.bankReviewBulk(input.action === "confirm"
      ? {action: input.action, rows, categories: Object.fromEntries(rows.map((id) => [id, input.categories[id]]))}
      : {action: input.action, rows});
    completed.push(...part.removed);
    failed.push(...part.failed);
  }
  return {removed: completed, failed, message: ""};
}

function send(request: ReviewSubmission, completed: number[]) {
  if (request.source === "bank") {
    return "bulk" in request ? sendBankBatch(request.bulk, completed)
      : reviewApi.bankReviewAction(request.sourceId, request.kind, request.input ?? {});
  }
  if ("bulk" in request) {
    return request.bulk.action === "import_safe" ? importsApi.confirmImportBatch(request.batchId, request.bulk.expected_count)
      : importsApi.importBulk(request.batchId, request.bulk);
  }
  return importsApi.importRowAction(request.sourceId, request.kind === "skip"
    ? {action: "skip", input: {}}
    : {action: request.kind, input: request.input});
}

const bankSuccess = {
  confirm: () => t("review.submit.bankConfirm"),
  force: () => t("review.submit.bankForce"),
  transfer: () => t("review.submit.bankTransfer"),
  skip: () => t("review.submit.bankSkip"),
};

const opKeys = {
  bank: ["review.submit.op.bank", "review.submit.done.bank"],
  bankBatch: ["review.submit.op.bankBatch", "review.submit.done.bankBatch"],
  csv: ["review.submit.op.csv", "review.submit.done.csv"],
  csvBatch: ["review.submit.op.csvBatch", "review.submit.done.csvBatch"],
  safe: ["review.submit.op.safe", "review.submit.done.safe"],
} as const;

function batchSummary(bank: boolean, count: number, failed: number) {
  const processed = bank
    ? t(count === 1 ? "review.submit.processedBankOne" : "review.submit.processedBankMany", {count})
    : t(count === 1 ? "review.submit.processedCsvOne" : "review.submit.processedCsvMany", {count});
  if (!failed) return processed;
  const pending = bank
    ? t(failed === 1 ? "review.submit.failedBankOne" : "review.submit.failedBankMany", {count: failed})
    : t(failed === 1 ? "review.submit.failedCsvOne" : "review.submit.failedCsvMany", {count: failed});
  return count ? processed + " " + pending : pending;
}

export async function submitReview(request: ReviewSubmission, publish: (feedback: ReviewActionFeedback) => void,
  committed: (removed: readonly number[], partial: boolean) => Promise<void>, batchChanged?: () => void) {
  const bulk = "bulk" in request;
  const bank = request.source === "bank";
  const operation = !bulk ? request.source : bank ? "bankBatch"
    : request.bulk.action === "import_safe" ? "safe" : "csvBatch";
  const [actionKey, completedKey] = opKeys[operation];
  const action = t(actionKey);
  const completed = t(completedKey);
  const removed: number[] = [];
  let response;
  try {
    response = await send(request, removed);
  } catch (reason) {
    if (operation === "safe" && reason instanceof ApiError && reason.status === 409) {
      publish({kind: "error", message: t("review.batchChanged")});
      batchChanged?.();
      return false;
    }
    const problem = t("review.submit.failed", {action, detail: reason instanceof Error ? ": " + reason.message : "."});
    let message = problem;
    if (bulk && bank) {
      // The bank commits rows individually. A lost response can follow a committed write.
      if (removed.length) message = batchSummary(true, removed.length, 0) + " " + problem;
      try {
        await committed(removed, true);
      } catch {
        message += " " + t("review.bankComparisonsError");
      }
    }
    publish({kind: "error", message});
    return false;
  }

  const failed = "failed" in response && response.failed.length > 0;
  let message = response.message;
  if (!bulk && bank) {
    const code = "warning_code" in response && response.warning_code;
    message = code === "rule_kept" ? t("review.submit.ruleKept") : code === "rule_failed" ? t("review.submit.ruleFailed")
      : ("warning" in response && response.warning) || bankSuccess[request.kind]();
  } else if (!bulk && (!message || getLocale() !== "es")) {
    message = t(request.kind === "category" ? "review.submit.csvCategory" : "review.submit.csvDone");
  } else if (bulk && "imported" in response) {
    message = t(response.imported === 1 ? "review.submit.importedOne" : "review.submit.importedMany", {count: response.imported});
  } else if (bulk && "failed" in response) {
    message = batchSummary(bank, response.removed.length, response.failed.length);
  }
  if (bulk || bank) publish({kind: failed ? "error" : "status", message});
  try {
    await committed(response.removed ?? [], failed);
    if (!bulk && !bank) publish({kind: "status", message});
  } catch (reason) {
    const detail = reason instanceof Error && reason.message ? " " + reason.message : "";
    publish({kind: "error", message: t(failed ? "review.submit.partialRefreshFailed" : "review.submit.refreshFailed", {completed, detail})});
  }
  return !failed;
}
