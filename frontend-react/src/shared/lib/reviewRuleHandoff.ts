import {dataLifetime} from "../api/client";
import type {MessageKey} from "../i18n/catalog";
import type {CategoryRuleMatch} from "../model/categories";

// Only the latest preview or save can authorize default checks in Review.
// Keep the conditions out of URLs, history and persistent browser storage.
const expected = new WeakMap<AbortSignal, CategoryRuleMatch>();

export function rememberRuleForReview(rule: CategoryRuleMatch) {
  expected.set(dataLifetime(), rule);
}

export function sameRuleConditions(a: CategoryRuleMatch, b: CategoryRuleMatch) {
  return a.id === b.id && a.category.id === b.category.id && a.category.display_name === b.category.display_name &&
    a.kind === b.kind &&
    a.description === b.description && a.match_mode === b.match_mode && a.priority === b.priority &&
    a.account_id === b.account_id && a.amount_min === b.amount_min && a.amount_max === b.amount_max;
}

export function ruleSelectionNotice(rule: CategoryRuleMatch): MessageKey | "" {
  const prior = expected.get(dataLifetime());
  if (!prior || prior.id !== rule.id) return "review.rulesCheckSelection";
  return sameRuleConditions(prior, rule) ? "" : "review.rulesChangedSelection";
}
