import {readErrorMessage} from "../../shared/lib/errors";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {useCallback, useEffect, useState} from "react";
import {ruleDestination} from "./settingsRoute";
import {RuleSettingsPanels} from "./CategorySettingsPanels";
import type {RuleChange} from "./CategorySettingsModel";
import {settingsApi as api} from "./api";
import type {CategoryRule} from "./types";
import {ErrorBanner, LoadingPanel, Panel, SectionHeader, StatusBanner} from "../../shared/components/ui";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {ViewLoadError} from "../../shared/components/ViewLoadError";
import type {Category} from "../../shared/model/categories";
import type {Account} from "../../shared/model/accounts";
import {t, useI18n} from "../../shared/i18n/catalog";

type RuleConflict = {rule_a: CategoryRule; rule_b: CategoryRule; reason: string};

type Settings = {rules: CategoryRule[]; conflicts: RuleConflict[]};
function withCommittedRule(data: Settings, change: RuleChange) {
  const id = "saved" in change ? change.saved.id : change.deleted;
  const rules = data.rules.filter((rule) => rule.id !== id);
  if ("saved" in change) {
    rules.push(change.saved);
    rules.sort((a, b) => a.priority - b.priority || a.description.localeCompare(b.description) || a.id - b.id);
  }
  const conflicts = data.conflicts.filter(({rule_a, rule_b}) => rule_a.id !== id && rule_b.id !== id);
  return {...data, rules, conflicts};
}

type Props = {
  categories: Category[];
  accounts?: Account[];
  routeKey?: string;
  visible?: boolean;
  privateAmounts?: boolean;
  onReviewRule?: (id: number) => void;
  onCategoriesChanged?: () => Promise<void>;
};

export function AutomationsView({
  categories, accounts = [], routeKey, onCategoriesChanged, onReviewRule, visible = true, privateAmounts,
}: Props) {
  const {t: tr} = useI18n();
  const routeSearchKey = routeKey || window.location.href;
  const {selectedRuleId, openRule, openRuleList} = ruleDestination(new URL(routeSearchKey).searchParams);
  const [data, setData] = useState<Settings | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const {loading: refreshing, read} = useLatestTask();

  const load = useCallback(() => read(async (current) => {
    setError("");
    try {
      const [{rules}, {conflicts}] = await Promise.all([api.categoryRules(), api.categoryRuleConflicts()]);
      if (!current()) return;
      setData({rules, conflicts: conflicts as RuleConflict[]});
    } catch (reason) {
      if (current()) throw reason;
    }
  }), [read]);
  const refresh = useCallback(() => load().catch((reason) => setError(readErrorMessage(reason, t("settings.automations.loadError")))), [load]);
  useEffect(() => {if (visible) void refresh();}, [refresh, visible]);

  const retry = useRetryFocus(refresh, {
    active: visible, loading: refreshing,
    target: error ? ".load-error-panel button" : ".settings-category-rules-section button",
  });
  if (!data) return error
    ? <ViewLoadError title={tr("settings.automations.embeddedTitle")} message={error} onRetry={retry} />
    : <LoadingPanel label={tr("settings.automations.loadingEmbedded")} />;

  const {rules, conflicts} = data;
  const missingRule = selectedRuleId !== null && !rules.some((rule) => rule.id === selectedRuleId);

  return (
    <div className="view-stack settings-category-rules-section" aria-busy={refreshing}>
      {error ? <ErrorBanner message={error} /> : null}
      {status ? <StatusBanner message={status} /> : null}
      {missingRule ? <p className="settings-rule-unavailable" role="status">{tr("settings.automations.ruleUnavailable")}</p> : null}

      <RuleSettingsPanels
        categories={categories}
        accounts={accounts}
        rules={rules}
        load={async (change) => {
          if (change) setData((current) => current && withCommittedRule(current, change));
          await load();
          await onCategoriesChanged?.();
        }}
        setStatus={setStatus}
        openRule={openRule}
        openRuleList={openRuleList || missingRule}
        selectedRuleId={selectedRuleId}
        newRuleRoute={openRule ? routeSearchKey : undefined}
        onReviewRule={onReviewRule}
        privateAmounts={privateAmounts}
        visible={visible} showHistory={visible}
      />

      {conflicts.length > 0 && <Panel>
        <SectionHeader title={tr("settings.automations.conflictsTitle")} detail={tr("settings.automations.conflictsDetail")} />
        <div className="stack-list compact-stack">
          {conflicts.map(({rule_a, rule_b, reason}) => (
            <div className="list-card" key={`${rule_a.id}-${rule_b.id}`}>
              <strong>{rule_a.description} ↔ {rule_b.description}</strong>
              <span>{tr("settings.automations.conflictsPriority", {reason, a: rule_a.priority, b: rule_b.priority})}</span>
            </div>
          ))}
        </div>
      </Panel>}
    </div>
  );
}
