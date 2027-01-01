import {useId, useState} from "react";
import {Button, TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {validateStatisticsRange} from "../../shared/api/statisticsRange";
import type {BootstrapPayload} from "../../shared/model/bootstrap";
import {availableAttribution, type TransactionUrlFilters} from "./transactionModel";
import {ledgerMonth} from "../../format";
import {prepareLedgerFilters} from "./useTransactionFilters";
import type {TransactionListPayload} from "./types";
import {useI18n} from "../../shared/i18n/catalog";

export function TransactionFilterSheet({initial, bootstrap, payload, onApply, onClear, onClose, inline}: {
  inline?: boolean;
  initial: TransactionUrlFilters;
  bootstrap: BootstrapPayload;
  payload: TransactionListPayload | null;
  onApply: (criteria: TransactionUrlFilters) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const [criteria, setDraft] = useState(initial);
  // Search stays live while the other criteria are being edited on desktop.
  const draft = {...criteria, query: initial.query};
  const [period, setPeriod] = useState(() => initial.dateFrom || initial.dateTo ? "range" : initial.month ? "month" : "");
  const {values, options, refundOptions, activeFilters} = prepareLedgerFilters(draft, draft.query, bootstrap, payload);
  const refundHelpId = useId();
  const patch = (change: Partial<TransactionUrlFilters>) => {
    const next = {...draft, ...change};
    // A root category includes its children in the ordinary ledger. Purchase
    // links reserve "category" for amounts booked directly to that root.
    if (change.statisticsAttribution === "purchase" && bootstrap.categories.some(
      (item) => String(item.id) === next.category && item.parent_id == null,
    )) {
      next.categoryFamily = next.category;
      next.category = "";
    }
    if (next.statisticsAttribution && availableAttribution(next, bootstrap.categories) !== next.statisticsAttribution) {
      next.statisticsAttribution = "";
    }
    setDraft(next);
  };
  const invalidRange = Boolean(draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo);
  const explainRefund = !initial.statisticsAttribution && !invalidRange && refundOptions.some(({disabled}) => disabled);
  return <ActionSheet inline={inline} title={t("tx.filters")} onClose={onClose}>
    <form className="transactions-filter-form" onSubmit={(event) => {
      event.preventDefault();
      if (!invalidRange) onApply({...draft, page: 1});
    }}>
      <label>{t("tx.dates")}
        <select value={period} data-initial-focus onChange={(event) => {
          const value = event.currentTarget.value;
          setPeriod(value);
          patch({dateFrom: "", dateTo: "", month: value === "month" ? ledgerMonth() : ""});
        }}>
          <option value="">{t("tx.allDates")}</option>
          <option value="month">{t("tx.oneMonth")}</option>
          <option value="range">{t("tx.customRange")}</option>
        </select>
      </label>
      {period === "month" && <label>{t("stats.col.month")}
        <input type="month" value={draft.month} required onChange={(event) => patch({month: event.currentTarget.value})} />
      </label>}
      {period === "range" && <div className="transactions-filter-form__dates">
        <label>{t("stats.from")}<input type="date" value={draft.dateFrom} onChange={(event) => patch({dateFrom: event.currentTarget.value})} /></label>
        <label>{t("stats.to")}<input type="date" value={draft.dateTo} onChange={(event) => patch({dateTo: event.currentTarget.value})} /></label>
        {invalidRange && <p role="alert">{t("tx.invalidDateRange")}</p>}
      </div>}
      <label>{t("dashboard.activationStepAccount")}
        <select value={draft.account} onChange={(event) => patch({account: event.currentTarget.value})}>
          <option value="">{t("tx.allAccounts")}</option>
          {draft.account && !options.accounts.some(({value}) => value === draft.account) &&
            <option value={draft.account}>{t("tx.inactiveAccountNum", {id: draft.account})}</option>}
          {options.accounts.map(({value, label}) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>{t("tx.categoryLabel")}
        <select value={values.category} onChange={(event) => {
          const value = event.currentTarget.value;
          patch(value.startsWith("family:") ? {category: "", categoryFamily: value.slice(7)} : {category: value, categoryFamily: ""});
        }}>
          <option value="">{t("tx.allCategories")}</option>
          {options.categories.map(({value, label}) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="transactions-filter-form__pair">
        <label>{t("tx.type")}
          <select value={draft.kind} onChange={(event) => patch({kind: event.currentTarget.value})}>
            <option value="">{t("common.all")}</option>
            {options.kinds.map(({value, label}) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>{t("tx.source")}
          <select value={draft.source} onChange={(event) => patch({source: event.currentTarget.value})}>
            <option value="">{t("common.all")}</option>
            {options.sources.map(({value, label}) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      <label>{t("tx.exactConcept")}
        <input type="text" value={draft.exactDescription ?? ""} onChange={(event) => patch({exactDescription: event.currentTarget.value, matchSubscription: undefined})} />
      </label>
      <div className="transactions-filter-form__quick">
        <label><input type="checkbox" checked={Boolean(draft.hasAttachment)}
          onChange={(event) => patch({hasAttachment: event.currentTarget.checked ? "1" : ""})} />{t("tx.onlyWithReceipt")}</label>
      </div>
      <div className="transactions-filter-form__pair transactions-filter-form__attribution">
        <label>{t("tx.analyticsBasis")}
          <select value={draft.analytics} onChange={(event) => patch({analytics: event.currentTarget.value})}>
            <option value="all">{t("common.allFeminine")}</option>
            <option value="included">{t("tx.analyticsOnly")}</option>
            <option value="excluded">{t("tx.excludedOnly")}</option>
          </select>
        </label>
        <label>{t("stats.refunds")}
          <select value={draft.statisticsAttribution} aria-describedby={explainRefund ? refundHelpId : undefined} onChange={(event) =>
            patch({statisticsAttribution: event.currentTarget.value ? availableAttribution(draft, bootstrap.categories) : ""})}>
            {refundOptions.map(({label, value, disabled}) =>
              <option key={value} value={value} disabled={disabled}>{label}</option>)}
          </select>
        </label>
      </div>
      {explainRefund && <p id={refundHelpId}>{!draft.dateFrom || !draft.dateTo
        ? t("tx.refundHelpNoRange")
        : validateStatisticsRange({from: draft.dateFrom, to: draft.dateTo}) ||
          t("tx.refundHelpCriteria")}</p>}
      {initial.statisticsAttribution && !draft.statisticsAttribution &&
        <p role="status">{t(initial.statisticsAttribution === "income" ? "tx.refundChangedToIncome" : "tx.refundChangedToDate")}</p>}
      <div className="ui-sheet__actions">
        {activeFilters.length ? <TextButton onClick={onClear}>{t("tx.removeFilters")}</TextButton> : <TextButton onClick={onClose}>{t("common.cancel")}</TextButton>}
        <Button type="submit" variant="primary" disabled={invalidRange}>{t("tx.applyFilters")}</Button>
      </div>
    </form>
  </ActionSheet>;
}
