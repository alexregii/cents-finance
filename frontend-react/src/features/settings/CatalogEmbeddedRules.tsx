import {matchModeLabel, ruleImpact} from "./CategorySettingsModel";
import {useState} from "react";
import {euro} from "../../format";
import {useI18n} from "../../shared/i18n/catalog";
import {useRowActions} from "../../shared/hooks/useAsyncAction";
import {Button} from "../../ui/controls/Button";
import {AppliedRule, ApplyRuleDialog, useRuleApplications, type Preview} from "./RuleApplication";
import type {CategoryRule} from "./types";

type Props = {
  rules: CategoryRule[];
  onRefresh: () => Promise<void>;
  setStatus: (value: string) => void;
};

export function CatalogEmbeddedRules({rules, onRefresh, setStatus}: Props) {
  const {t} = useI18n();
  const [results, setResults] = useState<Record<number, Preview | null>>({});
  const [testing, test] = useRowActions<number>();
  const actions = useRuleApplications(rules, onRefresh, setStatus);
  const show = (id: number, preview: Preview | null) => setResults((entries) => ({...entries, [id]: preview}));
  const preview = (rule: CategoryRule) => test(rule.id, async () => show(rule.id, await actions.preview(rule)));

  return <>
    <section className="rules-manager">
      <div className="rules-manager-head">
        <div>
          <h3>{t("settings.rules.byPriority")}</h3>
          <p>{t("settings.rules.byPriorityDesc")}</p>
        </div>
        <span className="status-chip">{rules.length} {t(rules.length === 1 ? "settings.cat.ruleOne" : "settings.cat.ruleMany")}</span>
      </div>
      {rules.map((rule) => {
        const {id, account, amount_min, amount_max} = rule;
        const tested = results[id];
        const result = tested?.rule === rule && tested.result;
        const busy = testing.has(id);
        return <div className="rule-row" key={id}>
          <span className="priority-number">{rule.priority}</span>
          <div className="catalog-name">
            <strong>{rule.description}</strong>
            <small>
              {matchModeLabel(rule.match_mode)} · {rule.category.display_name}
              {account && ` · ${account.name}`}
              {(amount_min !== null || amount_max !== null) && <>
                {" · "}{amount_min === null ? "…" : euro(amount_min)}–{amount_max === null ? "…" : euro(amount_max)}
              </>}
            </small>
          </div>
          <span className="rule-count">
            {rule.last_test_result?.changes !== undefined ? `${rule.last_test_result.changes} ${t(rule.last_test_result.changes === 1 ? "settings.rules.changeOne" : "settings.rules.changeMany")}` : t("settings.rules.untested")}
          </span>
          <div className="rule-row-actions">
            <Button variant="secondary" className="compact-button" aria-disabled={busy || undefined}
              aria-busy={busy || undefined} onClick={() => void preview(rule)}>{t(busy ? "settings.rules.testing" : "settings.rules.test")}</Button>
            {result && <Button variant="primary" className="compact-button" disabled={busy || !result.changes}
              onClick={(event) => {
                event.currentTarget.focus({preventScroll: true});
                actions.confirm(tested);
              }}>{t("settings.rules.applyChanges")}</Button>}
          </div>
          {result && <span className="rule-preview">
            {ruleImpact(result)} · {t(result.bank_rows + result.csv_rows === 1 ? "settings.rules.pendingOne" : "settings.rules.pendingMany", {count: result.bank_rows + result.csv_rows})}
            {result.examples.length ? t("settings.rules.examplesInline", {examples: result.examples.slice(0, 3).map((item) => item.description).join(", ")}) : ""}
          </span>}
        </div>;
      })}
    </section>
    <AppliedRule actions={actions} compact />
    <ApplyRuleDialog actions={actions} onApplied={(id) => show(id, null)} />
  </>;
}
