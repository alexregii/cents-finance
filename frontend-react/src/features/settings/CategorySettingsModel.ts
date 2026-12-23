import {displayEuro} from "../../format";
import {t} from "../../shared/i18n/catalog";
import type {Account} from "../../shared/model/accounts";
import type {Category, CategoryRuleDraftInput} from "../../shared/model/categories";
import type {CategoryRule, CategoryRulePreview} from "./types";

export type CategoryRuleFormValues = {
  description: string;
  kind: CategoryRule["kind"];
  category: string;
  priority: string;
  match_mode: CategoryRule["match_mode"];
  account: string;
  amount_min: string;
  amount_max: string;
  active: boolean;
};

export const emptyRule: CategoryRuleFormValues = {
  description: "", kind: "expense", category: "", priority: "100", match_mode: "exact",
  account: "", amount_min: "", amount_max: "", active: true,
};
export const ruleFields = Object.keys(emptyRule) as (keyof CategoryRuleFormValues)[];

export function ruleFormValues(rule: CategoryRule | CategoryRuleDraftInput): CategoryRuleFormValues {
  const {description, kind, category, priority, match_mode, account, amount_min, amount_max, active} = rule;
  return {
    description, kind, match_mode, active,
    category: String(typeof category === "number" ? category : category.id),
    priority: String(priority),
    account: String(typeof account === "number" ? account : account?.id ?? ""),
    amount_min: String(amount_min ?? ""),
    amount_max: String(amount_max ?? ""),
  };
}

export const hasCategoryRuleDraftContent = (draft: CategoryRuleFormValues) =>
  ruleFields.some((key) => key === "description" ? Boolean(draft.description.trim()) : draft[key] !== emptyRule[key]);

export const sameCategoryRuleDraft = (left: CategoryRuleFormValues | undefined, right: CategoryRuleFormValues) =>
  Boolean(left && ruleFields.every((key) => left[key] === right[key]));

export type RuleChange = {saved: CategoryRule} | {deleted: number};

export type CategorySettingsPanelsProps = {
  categories: Category[];
  rules: CategoryRule[];
  load: (change?: RuleChange) => Promise<void>;
  setStatus: (message: string) => void;
  accounts?: Account[];
  showRules?: boolean;
  showCategoryList?: boolean;
  categoryIntent?: {id: number | null; parentId?: number | null; token: number};
  openRule?: boolean;
  openRuleList?: boolean;
  selectedRuleId?: number | null;
  newRuleRoute?: string;
  onReviewRule?: (id: number) => void;
  showHistory?: boolean;
  visible?: boolean;
  privateAmounts?: boolean;
};

export const matchModeLabel = (mode: CategoryRule["match_mode"]) => t(`settings.rules.mode.${mode}`);
export function applicationScope({transactions, bank_rows, csv_rows}: Pick<CategoryRulePreview, "transactions" | "bank_rows" | "csv_rows">) {
  return [
    transactions && t(transactions === 1 ? "settings.rules.scope.txOne" : "settings.rules.scope.txMany", {count: transactions}),
    bank_rows && t(bank_rows === 1 ? "settings.rules.scope.bankOne" : "settings.rules.scope.bankMany", {count: bank_rows}),
    csv_rows && t(csv_rows === 1 ? "settings.rules.scope.csvOne" : "settings.rules.scope.csvMany", {count: csv_rows}),
  ].filter(Boolean).join(" · ") || t("settings.rules.scope.none");
}

export const ruleImpact = ({changes, total}: CategoryRulePreview) => t("settings.rules.impact", {
  changes,
  changeWord: t(changes === 1 ? "settings.rules.changeOne" : "settings.rules.changeMany"),
  total,
  matchWord: t(total === 1 ? "settings.rules.matchOne" : "settings.rules.matchMany"),
});

export const ruleCountLabel = (count: number) => `${count} ${t(count === 1 ? "settings.cat.ruleOne" : "settings.cat.ruleMany")}`;

export const ruleScope = (rule: CategoryRule, privateAmounts = false) => [
  t("settings.rules.priority", {priority: rule.priority}),
  rule.account?.name,
  rule.amount_min !== null || rule.amount_max !== null
    ? t("settings.rules.amountRange", {
      min: rule.amount_min === null ? t("settings.rules.noMin") : displayEuro(rule.amount_min, privateAmounts),
      max: rule.amount_max === null ? t("settings.rules.noMax") : displayEuro(rule.amount_max, privateAmounts),
    })
    : "",
  !rule.active && t("settings.rules.inactive"),
].filter(Boolean).join(" · ");
