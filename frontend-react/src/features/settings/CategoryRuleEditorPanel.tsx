import {useId} from "react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {useI18n} from "../../shared/i18n/catalog";
import {ErrorBanner, StatusBanner} from "../../shared/components/ui";
import type {Account} from "../../shared/model/accounts";
import type {Category} from "../../shared/model/categories";
import type {CategoryRule} from "./types";
import type {useRuleEditor} from "./useRuleEditor";
import {Button} from "../../ui/controls/Button";
import {DecimalInput, FormField, Input, Select} from "../../ui/controls/FormField";
import {Save} from "lucide-react";

export function CategoryRuleEditorPanel({categories, accounts, editor}: {
  categories: Category[];
  accounts: Account[];
  editor: ReturnType<typeof useRuleEditor>;
}) {
  const {t} = useI18n();
  const accountError = useId();
  const {id, saving, error, form, toggle, submit, change, accountUnavailable, accountName} = editor;
  return <ActionSheet title={t(id === null ? "settings.rules.titleNew" : "settings.rules.titleEdit")} className="settings-editor" closeLabel={t("settings.rules.closeEditor")} onClose={toggle}>
    {editor.notice && <StatusBanner message={editor.notice} />}
    <form className="entry-form" aria-busy={saving} onSubmit={submit}>
      <FormField label={t("settings.rules.textLabel")} fullWidth><Input type="text" required disabled={saving} value={form.description} onChange={(event) => change({description: event.target.value})} placeholder={t("settings.rules.textPlaceholder")} /></FormField>
      <FormField label={t("settings.rules.matchLabel")}><Select disabled={saving} value={form.match_mode} onChange={(event) => change({match_mode: event.target.value as CategoryRule["match_mode"]})}><option value="exact">{t("settings.rules.modeLabel.exact")}</option><option value="contains">{t("settings.rules.modeLabel.contains")}</option><option value="starts_with">{t("settings.rules.modeLabel.starts_with")}</option><option value="ends_with">{t("settings.rules.modeLabel.ends_with")}</option></Select></FormField>
      <FormField label={t("settings.cat.type")}><Select disabled={saving} value={form.kind} onChange={(event) => change({kind: event.target.value as CategoryRule["kind"], category: ""})}><option value="expense">{t("settings.cat.expense")}</option><option value="income">{t("settings.cat.income")}</option></Select></FormField>
      <FormField label={t("planning.forms.category")} fullWidth><Select required disabled={saving} value={form.category} onChange={(event) => change({category: event.target.value})}><option value="">{t("settings.rules.selectCategory")}</option>{categories.filter((item) => item.kind === form.kind && (item.active || String(item.id) === form.category)).map((category) => <option key={category.id} value={category.id}>{category.display_name}</option>)}</Select></FormField>
      <FormField label={t("settings.rules.accountOpt")} fullWidth>
        <Select disabled={saving} value={form.account} aria-invalid={accountUnavailable || undefined}
          aria-describedby={accountUnavailable ? accountError : undefined} onChange={(event) => change({account: event.target.value})}>
          <option value="">{t("settings.rules.anyAccount")}</option>
          {accountUnavailable && <option value={form.account} disabled>
            {accountName ? t("settings.cat.inactivePrefix") + accountName : t("tx.inactiveAccountNum", {id: form.account})}
          </option>}
          {accounts.filter((account) => account.active).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
        </Select>
      </FormField>
      {accountUnavailable && <p className="ui-field--full message error" id={accountError}>{t("settings.rules.replaceAccount")}</p>}
      <div className="entry-form rule-conditions full">
        <FormField label={t("settings.rules.minAmount")}><DecimalInput disabled={saving} range="nonnegative" value={form.amount_min} onChange={(event) => change({amount_min: event.target.value})} placeholder={t("settings.rules.noMinCap")} /></FormField>
        <FormField label={t("settings.rules.maxAmount")}><DecimalInput disabled={saving} range="nonnegative" value={form.amount_max} onChange={(event) => change({amount_max: event.target.value})} placeholder={t("settings.rules.noMaxCap")} /></FormField>
        <FormField label={t("settings.rules.priorityLabel")}><Input disabled={saving} type="number" min="0" step="1" value={form.priority} onChange={(event) => change({priority: event.target.value})} /></FormField>
        <label className="check-row"><input type="checkbox" disabled={saving} checked={form.active} onChange={(event) => change({active: event.target.checked})} />{t("settings.rules.activeCheck")}</label>
      </div>
      <p className="rule-save-hint full">{t("settings.rules.saveHint")}</p>
      {error && <ErrorBanner message={error} />}
      <Button variant="primary" fullWidth type="submit" disabled={accountUnavailable} aria-disabled={saving || undefined} aria-busy={saving || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}><Save aria-hidden="true" /> {t(saving ? "settings.rules.saving" : "settings.rules.save")}</Button>
    </form>
  </ActionSheet>;
}
