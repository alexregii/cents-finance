import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import type {Category} from "../../shared/model/categories";
import {Button} from "../../ui/controls/Button";
import {FormField, Select} from "../../ui/controls/FormField";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {settingsApi as api, type MergePreview} from "./api";

const impactLabelKeys = {
  transactions: "settings.merge.impact.transactions",
  budgets: "settings.merge.impact.budgets",
  rules: "settings.merge.impact.rules",
  imports: "settings.merge.impact.imports",
  bank_transactions: "settings.merge.impact.bank_transactions",
  predictions: "settings.merge.impact.predictions",
} as const;

export function CategoryMergeSheet({source, categories, onRefresh, onClose}: {
  source: Category;
  categories: Category[];
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const [target, setTarget] = useState("");
  const [preview, show] = useState<MergePreview>();
  const [receipt, setReceipt] = useState<{message: string; undo?: number}>();
  const [error, setError] = useState("");
  const [busy, execute, pending] = useAsyncAction();
  const outcome = useRef<HTMLParagraphElement>(null);
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const {display_name} of categories) {
      if (seen.has(display_name)) repeated.add(display_name);
      seen.add(display_name);
    }
    return repeated;
  }, [categories]);
  const candidates = categories.filter((item) => item.active && !item.merged_into && item.kind === source.kind && source.id !== item.id);
  const name = ({id, display_name}: Category) => duplicateNames.has(display_name) ? `${display_name} (#${id})` : display_name;
  const change = (id: string) => {
    setTarget(id);
    show(undefined);
    setError("");
  };
  useLayoutEffect(() => {
    if (!busy && (preview || receipt || error)) outcome.current?.focus();
  }, [busy, preview, receipt, error]);

  const submit = () => execute(async () => {
    setError("");
    try {
      if (receipt?.undo) {
        const {partial} = await api.undoCategoryMerge(receipt.undo);
        setReceipt({message: t(partial ? "settings.merge.undonePartial" : "settings.merge.undone")});
      } else if (preview?.can_merge && !receipt) {
        const {operation, category} = await api.mergeCategories([source.id], preview.destination.id, preview);
        setReceipt({message: t("settings.merge.merged", {source: name(preview.sources[0].category), dest: name(category)}),
          undo: operation.reversible ? operation.id : undefined});
      } else if (!receipt && target) {
        show(await api.previewCategoryMerge([source.id], Number(target)));
        return;
      } else return;
    } catch (reason) {
      show(undefined);
      setError(errorMessage(reason, t("settings.merge.errOp")));
      return;
    }
    await onRefresh().catch(() => setError(t("settings.merge.errRefresh")));
  });

  return <ActionSheet title={t("settings.merge.title")} className="catalog-merge" onClose={() => {if (!pending()) onClose();}}>
    {receipt ? <>
      <p role="status" tabIndex={-1} ref={outcome}>{receipt.message}</p>
      {receipt.undo && <p>{t("settings.merge.undoHint")}</p>}
      <div className="ui-sheet__actions">
        {receipt.undo && <Button variant="secondary" loading={busy} loadingLabel={t("settings.merge.undoing")} onClick={submit}>{t("settings.merge.undo")}</Button>}
        <Button variant="primary" disabled={busy} onClick={onClose}>{t("settings.cat.done")}</Button>
      </div>
    </> : <>
      <p>{t("settings.merge.introBefore")}<strong>{name(preview?.sources[0].category ?? source)}</strong>{t("settings.merge.introAfter")}</p>
      <FormField label={t("settings.merge.destLabel")}>
        <Select disabled={busy} value={target} onChange={(event) => change(event.currentTarget.value)}>
          <option value="">{t("settings.merge.choose")}</option>
          {candidates.map((item) => <option key={item.id} value={item.id}>{name(item)}</option>)}
        </Select>
      </FormField>
      {preview && <>
        <p tabIndex={-1} ref={outcome}>{t("settings.merge.keepBefore")}<strong>{name(preview.destination)}</strong>.</p>
        <dl>{(Object.keys(impactLabelKeys) as (keyof typeof impactLabelKeys)[]).map((field) => (
          <div key={field}><dt>{t(impactLabelKeys[field])}</dt><dd>{preview.totals[field]}</dd></div>
        ))}</dl>
        {preview.destination.exclude_from_analytics !== preview.sources[0].category.exclude_from_analytics &&
          <p>{t(preview.destination.exclude_from_analytics ? "settings.merge.excludeHidden" : "settings.merge.excludeShown")}</p>}
        {!preview.can_merge && <div role="alert">
          <strong>{t("settings.merge.conflicts")}</strong>
          {preview.budget_conflicts.length > 0 && <p>{t("settings.merge.impact.budgets")} · {preview.budget_conflicts.join(", ")}</p>}
          {preview.rule_conflicts.length > 0 && <p>{t("settings.merge.impact.rules")} · {preview.rule_conflicts.join(", ")}</p>}
        </div>}
      </>}
      <div className="ui-sheet__actions">
        <Button variant="secondary" disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={busy} loadingLabel={t(preview ? "settings.merge.merging" : "settings.merge.checking")}
          disabled={!target || !!preview && !preview.can_merge} onClick={submit}>
          {t(preview ? "settings.merge.confirm" : "settings.merge.preview")}
        </Button>
      </div>
    </>}
    {error && <p role="alert" ref={!receipt ? outcome : undefined} tabIndex={-1}>{error}</p>}
  </ActionSheet>;
}
