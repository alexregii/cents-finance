import {importsApi} from "../../shared/api/imports";
import {getLocale} from "../../shared/i18n/locale";
import {t} from "../../shared/i18n/catalog";
import {reviewApi} from "./api";
import type {ReviewSubmission} from "./adapters/reviewAdapterTypes";
import type {ReviewActionFeedback} from "./types";

function send(request: ReviewSubmission) {
  if (request.source === "bank") {
    return "bulk" in request ? reviewApi.bankReviewBulk(request.bulk)
      : reviewApi.bankReviewAction(request.sourceId, request.kind, request.input ?? {});
  }
  if ("bulk" in request) {
    return request.bulk.action === "import_safe" ? importsApi.confirmImportBatch(request.batchId)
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
  committed: (removed: readonly number[], partial: boolean) => Promise<void>) {
  const bulk = "bulk" in request;
  const bank = request.source === "bank";
  const operation = !bulk ? request.source : bank ? "bankBatch"
    : request.bulk.action === "import_safe" ? "safe" : "csvBatch";
  const [actionKey, completedKey] = opKeys[operation];
  const action = t(actionKey);
  const completed = t(completedKey);
  let response;
  try {
    response = await send(request);
  } catch (reason) {
    publish({kind: "error", message: t("review.submit.failed", {action, detail: reason instanceof Error ? ": " + reason.message : "."})});
    return false;
  }

  const failed = "failed" in response && response.failed.length > 0;
  let message = response.message;
  if (!bulk && bank) {
    const code = "warning_code" in response && response.warning_code;
    message = code === "rule_kept" ? t("review.submit.ruleKept") : code === "rule_failed" ? t("review.submit.ruleFailed")
      : ("warning" in response && response.warning) || bankSuccess[request.kind]();
  } else if (!bulk && (!message || getLocale() === "en")) {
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
