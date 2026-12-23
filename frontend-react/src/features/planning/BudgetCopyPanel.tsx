import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {Copy, Loader2} from "lucide-react";
import {euro, formatMonth} from "../../format";
import {ApiError} from "../../shared/api/client";
import {ErrorBanner} from "../../shared/components/ui";
import {errorMessage} from "../../shared/lib/errors";
import {Button} from "../../ui/controls/Button";
import {FormField, Input} from "../../ui/controls/FormField";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {useI18n} from "../../shared/i18n/catalog";
import {planningApi, type BudgetCopyPreview} from "./api";

export function BudgetCopyPanel({targetMonth, disabled, onClose, copying, copy, onApplied}: {
  targetMonth: string;
  disabled?: boolean;
  onClose: (restoreFocus?: boolean) => void;
  copying: boolean;
  copy: (work: () => Promise<void>) => Promise<void>;
  onApplied: (budgetId: number, message: string) => Promise<void>;
}) {
  const {t} = useI18n();
  const statusLabels = {
    new: t("planning.copy.status.new"),
    existing: t("planning.copy.status.existing"),
    inactive: t("planning.copy.status.inactive"),
    unsupported: t("planning.copy.status.unsupported"),
  };
  const [sourceMonth, setSourceMonth] = useState("");
  const [preview, setPreview] = useState<(BudgetCopyPreview & {selected: Set<number>}) | null>(null);
  const {loading: previewing, read, cancel, snapshot, error, setError} = useLatestRead(t("planning.copy.previewError"));
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const busy = previewing || copying;
  const blocked = disabled || busy;
  const invalidSource = !sourceMonth || sourceMonth === targetMonth;

  const resetPreview = () => {
    cancel();
    setPreview(null);
    setError("");
  };
  useLayoutEffect(resetPreview, [targetMonth, cancel, setError]);

  const openPreview = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (blocked) return;
    if (invalidSource) {
      setError(t("planning.copy.sameMonth"));
      sourceInputRef.current?.focus({preventScroll: true});
      return;
    }
    setPreview(null);
    await read((signal) => planningApi.previewBudgetCopy(sourceMonth, targetMonth, signal), (next) => {
      if (next.source_month !== sourceMonth || next.target_month !== targetMonth) {
        throw new Error(t("planning.copy.monthMismatch"));
      }
      const defaults = next.items.filter((item) => item.can_copy && item.status === "new" && item.selected_by_default);
      setPreview({...next, selected: new Set(defaults.map((item) => item.category.id))});
    });
  };

  const toggleCategory = (categoryId: number, checked: boolean) => {
    if (!preview || blocked) return;
    const selected = new Set(preview.selected);
    if (checked) selected.add(categoryId);
    else selected.delete(categoryId);
    setPreview({...preview, selected});
  };

  const copySelected = async () => {
    if (!preview?.selected.size || blocked) return;
    await copy(async () => {
      const current = snapshot();
      setError("");
      try {
        const result = await planningApi.copyBudgets(preview.preview_token, [...preview.selected]);
        if (!current()) return;
        const messages = [
          result.created ? t(result.created === 1 ? "planning.copy.newOne" : "planning.copy.newMany", {count: result.created}) : "",
          result.updated ? t(result.updated === 1 ? "planning.copy.updatedOne" : "planning.copy.updatedMany", {count: result.updated}) : "",
          result.unchanged ? t(result.unchanged === 1 ? "planning.copy.unchangedOne" : "planning.copy.unchangedMany", {count: result.unchanged}) : "",
        ].filter(Boolean);
        const budgetId = result.budget_ids[0];
        if (!budgetId) throw new Error(t("planning.copy.noBudgetIds"));
        const message = messages.length
          ? t("planning.copy.completed", {messages: messages.join(", ")})
          : t("planning.copy.alreadyUpToDate");
        await onApplied(budgetId, message);
        if (current()) {
          setPreview(null);
          onClose(false);
        }
      } catch (exception) {
        if (!current()) return;
        const stale = exception instanceof ApiError && exception.status === 409;
        setError(stale
          ? t("planning.copy.stale", {message: exception.message})
          : errorMessage(exception, t("planning.copy.failed")));
        if (stale) {
          setPreview(null);
          const source = sourceInputRef.current;
          if (source && !source.closest("[inert]")) source.focus({preventScroll: true});
        }
      }
    });
  };

  const count = preview?.selected.size ?? 0;
  const totals = {new: 0, existing: 0, inactive: 0, unsupported: 0};
  let selectedExisting = 0;
  if (preview) for (const item of preview.items) {
    totals[item.status]++;
    if (item.status === "existing" && preview.selected.has(item.category.id)) selectedExisting++;
  }
  const copyLabel = count ? t(count === 1 ? "planning.copy.copyCountOne" : "planning.copy.copyCountMany", {count}) : t("planning.copy.selectBudgets");
  const copyButton = (step: "preview" | "copy") => {
    const apply = step === "copy";
    const pending = apply ? copying : previewing;
    const label = apply ? copyLabel : preview ? t("planning.copy.refreshPreview") : t("planning.copy.viewPreview");
    return <Button variant={apply ? "primary" : "secondary"} type={apply ? "button" : "submit"}
      aria-disabled={blocked || (apply ? !count : invalidSource) || undefined} aria-busy={pending || undefined}
      onClick={apply ? copySelected : undefined}>
      {pending ? <Loader2 className="spin" aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {pending ? apply ? t("planning.copy.copying") : t("planning.copy.preparing") : label}
    </Button>;
  };
  const countLabel = (total: number, singular: string, plural: string) =>
    <><AnimatedNumber value={total} /> {total === 1 ? singular : plural}</>;

  return (
    <section id="planning-budget-copy-panel" className="budget-copy-panel" aria-label={t("planning.budgets.copyTitle")} aria-busy={busy}>
      <div className="budget-copy-intro">
        <p>{t("planning.copy.intro")}</p>
        <p>{t("planning.copy.destination")} <strong>{formatMonth(`${targetMonth}-01`)}</strong></p>
      </div>
      <form className="budget-copy-form" onSubmit={openPreview}>
        <FormField label={t("planning.copy.sourceMonth")}>
          <Input
            ref={sourceInputRef}
            name="budget-copy-source-month"
            type="month"
            required
            readOnly={busy}
            value={sourceMonth}
            onChange={(event) => {
              resetPreview();
              setSourceMonth(event.target.value);
            }}
          />
        </FormField>
        <div className="budget-copy-actions">
          <Button
            variant="secondary"
            type="button"
            aria-disabled={blocked || undefined}
            onClick={() => {if (!blocked) onClose(true);}}
          >{t("common.cancel")}</Button>
          {copyButton("preview")}
        </div>
      </form>
      {error ? <ErrorBanner message={error} /> : null}
      {preview ? <div className="budget-copy-preview">
        <p role="status">
          {t("planning.copy.previewLabel")} {countLabel(totals.new, t("planning.copy.previewNewOne"), t("planning.copy.previewNewMany"))},{" "}
          {countLabel(totals.existing, t("planning.copy.previewExistingOne"), t("planning.copy.previewExistingMany"))}{t("planning.copy.and")}
          {countLabel(totals.inactive, t("planning.copy.previewInactiveOne"), t("planning.copy.previewInactiveMany"))}{totals.unsupported > 0 && <> · {t(totals.unsupported === 1 ? "planning.copy.unsupportedOne" : "planning.copy.unsupportedMany", {count: totals.unsupported})}</>}.
        </p>
        {preview.items.length ? <fieldset className="budget-copy-list">
          <legend>{t("planning.copy.legend")}</legend>
          <ul>
            {preview.items.map((item) => {
              const categoryId = item.category.id;
              const action = item.status === "existing" ? t("planning.copy.overwrite") : t("planning.copy.copy");
              const target = item.destination_limit === null ? t("planning.copy.noDestBudget") : t("planning.copy.destLimit", {amount: euro(Number(item.destination_limit))});
              return <li key={categoryId}>
                <label className={`budget-copy-item${!item.can_copy ? " is-disabled" : ""}`}>
                  <input
                    type="checkbox"
                    aria-label={t("planning.copy.itemAria", {action, name: item.category.display_name})}
                    checked={preview.selected.has(categoryId)}
                    disabled={!item.can_copy || blocked}
                    onChange={(event) => toggleCategory(categoryId, event.target.checked)}
                  />
                  <span className="budget-copy-item-copy">
                    <strong>{item.category.display_name}</strong>
                    <small>{t("planning.copy.sourceLimit", {amount: euro(Number(item.source_limit))})} · {target}</small>
                  </span>
                  <span className="status-chip">{statusLabels[item.status]}</span>
                </label>
              </li>;
            })}
          </ul>
        </fieldset> : <p className="budget-copy-empty">{t("planning.copy.empty")}</p>}
        {preview.items.length && !preview.items.some((item) => item.can_copy) ? <p className="budget-copy-empty">{t("planning.copy.noActive")}</p> : null}
        {selectedExisting ? <p className="budget-copy-warning">{t(selectedExisting === 1 ? "planning.copy.willUpdateOne" : "planning.copy.willUpdateMany", {count: selectedExisting})}</p> : null}
        <div className="budget-copy-confirm">{copyButton("copy")}</div>
      </div> : null}
    </section>
  );
}
