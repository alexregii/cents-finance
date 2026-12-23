import type {ReviewCategoryRuleMatch} from "./types";
import {sameRuleConditions} from "../../shared/lib/reviewRuleHandoff";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import {t} from "../../shared/i18n/catalog";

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
    if (!matches.length || prepared.decision !== "pending") continue;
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
        !rule.review_version ? t("review.blocked.individual") : "";
      const warnings = [savedCategory && t("review.warn.before", {name: savedCategory.display_name}), conflict && t("review.warn.multipleRules"), attentionIssues.length > 0 && t("review.withWarning")]
        .filter(Boolean).join(" · ");
      choice.candidates.push({
        prepared, reason: blocked || warnings, version: blocked ? undefined : rule.review_version,
        selected: !blocked && !warnings,
      });
    }
  }
  return [...choices.values()].sort((a, b) => ruleOrder(a.rule, b.rule));
}
