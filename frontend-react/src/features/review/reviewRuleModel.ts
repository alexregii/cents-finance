import type {ReviewCategoryRuleMatch} from "./types";
import {isIsoDate} from "../../shared/api/statisticsRange";
import {sameRuleConditions} from "../../shared/lib/reviewRuleHandoff";
import type {Category} from "../../shared/model/categories";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import type {ReviewEditorSource} from "./adapters/reviewEditorAdapter";
import {t} from "../../shared/i18n/catalog";

const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const validVersion = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function validAmount(amount: number) {
  // The ledger supports up to 12 whole digits and two fractional digits.
  return amount > 0 && amount <= 999_999_999_999.99 && Math.round(amount * 100) / 100 === amount;
}

function sameDestination(item: Category, category: Category) {
  return item?.active && item.merged_into == null && item.id === category.id && item.kind === category.kind &&
    item.display_name === category.display_name && item.parent_id === category.parent_id &&
    item.exclude_from_analytics === category.exclude_from_analytics;
}

// Rust owns matching and precedence. Only accept its explicit reference to the first live match.
export function suggestedRule(origin: ReviewEditorSource, categories: readonly Category[]): PreparedReview["ruleSuggestion"] {
  const {row} = origin;
  const reference = row.category_suggestion;
  if (reference?.source !== "rule" || !positiveInteger(reference.rule_id) || !positiveInteger(row.id)) return;
  if (row.status !== "pending" || row.category !== null || row.kind !== "expense" || row.reopened_split || row.reopened_refund ||
      row.comparison !== null || row.possible_duplicate || !row.description.trim() || !validAmount(row.amount)) return;
  const policy = row.review;
  if (!policy?.editable_category || !policy.can_select || policy.can_choose_refund || policy.warnings.length) return;

  const matches = row.category_rule_matches;
  const rule = matches?.[0];
  if (!rule || rule.id !== reference.rule_id || !validVersion(rule.review_version) || rule.kind !== row.kind ||
      !Number.isSafeInteger(rule.priority) || rule.priority < 0 || typeof rule.description !== "string" || !rule.description.trim() ||
      !["exact", "contains", "starts_with", "ends_with"].includes(rule.match_mode)) return;
  if ((rule.amount_min !== null && (!Number.isFinite(rule.amount_min) || row.amount < rule.amount_min)) ||
      (rule.amount_max !== null && (!Number.isFinite(rule.amount_max) || row.amount > rule.amount_max))) return;
  const account = origin.source === "bank" ? origin.row.bank_account.account : origin.batch.account;
  if (!account.active || !positiveInteger(account.id) || (rule.account_id !== null && rule.account_id !== account.id)) return;
  const {category} = rule;
  if (!category || !positiveInteger(category.id) || category.kind !== row.kind || !category.display_name?.trim() ||
      !categories.some((item) => sameDestination(item, category)) ||
      !matches.every((match) => sameDestination(match.category, category))) return;

  if (origin.source === "bank") {
    const bank = origin.row;
    if (!isIsoDate(bank.booking_date) || bank.currency !== "EUR" || bank.fee_transaction_id !== null ||
        bank.possible_transfer || bank.possibly_independent || bank.balance_after_conflicted ||
        (bank.prediction?.category && bank.prediction.category.id !== category.id) ||
        (bank.suggested_category && bank.suggested_category.id !== category.id)) return;
  } else if (origin.row.transaction_id !== null || !positiveInteger(origin.batch.id) || origin.row.batch_id !== origin.batch.id ||
      origin.batch.status !== "review" || !isIsoDate(origin.row.date)) return;
  return {...rule, review_version: rule.review_version};
}

// The ledger allows just one rule per normalized description and movement type.
// Settings reloads the rule by ID for inspection. Only applying it needs a
// review version, which the server omits when its category is already saved.
export function existingConceptRule(row: PreparedReview) {
  return row.categoryRuleMatches?.find((rule) =>
    positiveInteger(rule.id) && rule.kind === row.draft.kind &&
    (rule.account_id === null || rule.account_id === row.contextAccountId) &&
    (rule.match_mode === "exact" || rule.description === row.item.description));
}

export type ReviewRuleGroup = Readonly<{
  id: string;
  source: PreparedReview["source"];
  accountId: number;
  batchId: number | null;
  kind: PreparedReview["draft"]["kind"];
  rule: ReviewCategoryRuleMatch;
  rows: readonly PreparedReview[];
}>;

export type ReviewRuleConflict = Readonly<{
  prepared: PreparedReview;
  matches: readonly ReviewCategoryRuleMatch[];
  reason: string;
}>;

const ruleOrder = (left: ReviewCategoryRuleMatch, right: ReviewCategoryRuleMatch) =>
  left.priority - right.priority || left.description.localeCompare(right.description) || left.id - right.id;

function individualReason(prepared: PreparedReview, matches: readonly ReviewCategoryRuleMatch[]) {
  if (new Set(matches.map((rule) => rule.category.id)).size > 1) return t("review.reason.multipleRules");
  if (!matches[0].category.active) return t("review.reason.inactiveCategory");
  if (prepared.attentionIssues.length) return prepared.attentionIssues.map((issue) => issue.message).join(" ");
  if (prepared.capabilities.canChooseRefund) return t("review.reason.refunds");
  if (prepared.draft.kind === "transfer" || matches[0].kind !== prepared.draft.kind) return t("review.reason.transfers");
  const nonCategoryIssues = prepared.blockingIssues.filter((issue) => issue.code !== "category-missing");
  if (nonCategoryIssues.length) return nonCategoryIssues.map((issue) => issue.message).join(" ");
  if (!prepared.contextAccountId) return t("review.reason.contextAccount");
  if (prepared.draft.category && prepared.draft.category !== String(matches[0].category.id)) return t("review.reason.draftCategory");
  if (prepared.draftIsDirty) return t("review.reason.dirtyDraft");
  if (prepared.suggestion?.category && prepared.suggestion.category.name !== matches[0].category.display_name) {
    return t("review.reason.suggestionDiff");
  }
  return "";
}

export function buildReviewRuleGroups(preparedRows: readonly PreparedReview[]): {groups: ReviewRuleGroup[]; conflicts: ReviewRuleConflict[]} {
  const grouped = new Map<string, Omit<ReviewRuleGroup, "rows"> & {rows: PreparedReview[]}>();
  const conflicts: ReviewRuleConflict[] = [];
  for (const prepared of preparedRows) {
    const matches = prepared.categoryRuleMatches ?? [];
    if (!matches.length || prepared.decision !== "pending" || prepared.requiresRuleSelection) continue;
    const reason = individualReason(prepared, matches);
    if (reason) {
      conflicts.push({prepared, matches, reason});
      continue;
    }
    const rule = matches[0];
    const accountId = prepared.contextAccountId!;
    const batchId = prepared.contextBatchId ?? null;
    const id = `${prepared.source}:${batchId ?? "bank"}:${accountId}:${prepared.draft.kind}:${rule.id}:${rule.category.id}`;
    const current = grouped.get(id);
    if (current) current.rows.push(prepared);
    else grouped.set(id, {id, source: prepared.source, accountId, batchId, kind: prepared.draft.kind, rule, rows: [prepared]});
  }
  const groups = [...grouped.values()].filter((group) => group.rows.length > 1);
  for (const {rows} of groups) rows.sort((a, b) => a.item.date.localeCompare(b.item.date) || a.sourceId - b.sourceId);
  groups.sort((left, right) => ruleOrder(left.rule, right.rule) || left.accountId - right.accountId || left.source.localeCompare(right.source));
  return {groups, conflicts: conflicts.sort((left, right) => left.prepared.sourceId - right.prepared.sourceId)};
}

export type RuleCandidate = {
  prepared: PreparedReview;
  version?: string;
  reason: string;
  selected: boolean;
};

type PendingRule = {rule: ReviewCategoryRuleMatch; candidates: RuleCandidate[]};

// Rust supplies both the matches and permission to apply each one. The UI
// selects conservative defaults and keeps local edits out of the request.
export function pendingRules(rows: readonly PreparedReview[]) {
  const choices = new Map<number, PendingRule>();
  for (const prepared of rows) {
    if (prepared.decision !== "pending") continue;
    const matches = prepared.categoryRuleMatches ?? [];
    const conflict = new Set(matches.map(({category}) => category.id)).size > 1;
    for (const rule of matches) {
      let choice = choices.get(rule.id);
      if (!choice) {
        choice = {rule, candidates: []};
        choices.set(rule.id, choice);
      }
      const {savedCategory, draftIsDirty, attentionIssues} = prepared;
      const changed = !sameRuleConditions(choice.rule, rule);
      const blocked = changed ? t("review.blocked.ruleChanged") : draftIsDirty ? t("review.blocked.draftKept") :
        !rule.category.active ? t("review.blocked.inactiveCat") :
        savedCategory?.id === rule.category.id ? t("review.blocked.alreadySame") :
        !validVersion(rule.review_version) ? t("review.blocked.individual") : "";
      const warnings = [savedCategory && t("review.warn.before", {name: savedCategory.display_name}), conflict && t("review.warn.multipleRules"), attentionIssues.length > 0 && t("review.withWarning")]
        .filter(Boolean).join(" · ");
      choice.candidates.push({
        prepared, reason: blocked || warnings, version: blocked ? undefined : rule.review_version,
        selected: !blocked && !warnings && !prepared.requiresRuleSelection,
      });
    }
  }
  return [...choices.values()].sort((a, b) => ruleOrder(a.rule, b.rule));
}
