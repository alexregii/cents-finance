import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {Save} from "lucide-react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ErrorBanner} from "../../shared/components/ui";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {t, useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import type {Category} from "../../shared/model/categories";
import {Button} from "../../ui/controls/Button";
import {FormField, Input, Select} from "../../ui/controls/FormField";
import {settingsApi} from "./api";
import type {CategorySettingsPanelsProps} from "./CategorySettingsModel";

type EditorProps = Pick<CategorySettingsPanelsProps, "categories" | "load" | "setStatus" | "categoryIntent">;
const empty = {name: "", kind: "expense" as Category["kind"], parent: "", color: "#8e8e93", icon: "", active: true, exclude_from_analytics: false};
type Values = typeof empty;

function values({name, kind, color, icon, active, exclude_from_analytics, parent_id}: Category): Values {
  return {name, kind, parent: String(parent_id ?? ""), color, icon, active, exclude_from_analytics};
}

export function revealEditorForm(form: HTMLElement | null) {
  form?.scrollIntoView?.({block: "nearest", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
}

export function useCategoryEditor({categories, load, setStatus, categoryIntent}: EditorProps) {
  const [target, setTarget] = useState<Category | "new" | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Values>>({});
  const [saving, save, isSaving] = useAsyncAction();
  const [error, setError] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const editing = target && target !== "new" ? target : null;
  const key = editing?.id ?? "new";
  const form = drafts[key] ?? (editing ? values(editing) : empty);
  const focusName = () => formRef.current?.querySelector<HTMLInputElement>("input[required]")?.focus({preventScroll: true});

  const edit = (category?: Category, parentId?: number | null) => {
    if (isSaving()) {
      setStatus(t("settings.cat.edit.wait"));
      return;
    }
    setError("");
    setTarget(category ?? "new");
    if (!category && parentId !== undefined) {
      const parent = categories.find((item) => item.id === parentId);
      const defaults = parent ? {kind: parent.kind, parent: String(parent.id), color: parent.color} : {parent: ""};
      setDrafts((current) => ({...current, new: {...(current.new ?? empty), ...defaults}}));
    }
  };

  useEffect(() => {
    if (categoryIntent) edit(categories.find((item) => item.id === categoryIntent.id), categoryIntent.parentId);
  }, [categoryIntent?.token]);
  useLayoutEffect(() => {if (!saving) focusName();}, [saving]);

  const toggle = () => {
    if (isSaving()) return;
    setError("");
    setTarget(target ? null : "new");
  };
  const change = (patch: Partial<Values>) => {
    setError("");
    setDrafts((current) => ({...current, [key]: {...(current[key] ?? form), ...patch}}));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form.name.trim()) return;
    const submitted = event.currentTarget;
    return save(async () => {
      setError("");
      setStatus("");
      try {
        if (editing) {
          // Both flags belong to the catalog and can change while a draft is open.
          const {active, is_favorite} = categories.find((item) => item.id === editing.id) ?? editing;
          await settingsApi.updateCategory(editing.id, {...form, active, is_favorite});
        } else await settingsApi.createCategory(form);
      } catch (reason) {
        setError(errorMessage(reason, t("settings.cat.edit.saveError")));
        return;
      }
      setDrafts(({[key]: saved, ...remaining}) => remaining);
      setStatus(t(editing ? "settings.cat.edit.updated" : "settings.cat.edit.created"));
      submitted.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
      setTarget(null);
      await load().catch(() => {
        setStatus("");
        setError(t(editing ? "settings.cat.edit.refreshUpdated" : "settings.cat.edit.refreshCreated"));
      });
    });
  };

  return {categories, editing, open: target !== null, form, formRef, edit, toggle, change, submit, saving, error};
}

export function CategoryEditor({categories, editing, open, form, formRef, toggle, change, submit, saving, error}: ReturnType<typeof useCategoryEditor>) {
  const {t} = useI18n();
  const valid = Boolean(form.name.trim());
  if (!open) return error ? <ErrorBanner message={error} /> : null;
  const hasChildren = Boolean(editing && (editing.child_count || categories.some((item) => item.parent_id === editing.id)));
  const parents = categories.filter((item) => item.id !== editing?.id && item.kind === form.kind && !item.parent_id);
  return <ActionSheet title={t(editing ? "settings.cat.edit.titleEdit" : "settings.cat.newCategory")} className="settings-editor"
    closeLabel={t("settings.cat.edit.close")} onClose={toggle}>
    {error && <ErrorBanner message={error} />}
    <form ref={formRef} className="entry-form" aria-busy={saving} onSubmit={submit}>
      <FormField label={t("settings.cat.edit.name")} fullWidth><Input type="text" required disabled={saving} value={form.name} onChange={(event) => change({name: event.target.value})} /></FormField>
      <FormField label={t("settings.cat.type")}><Select disabled={saving || hasChildren} value={form.kind} onChange={(event) => change({kind: event.target.value as Category["kind"], parent: ""})}><option value="expense">{t("settings.cat.expense")}</option><option value="income">{t("settings.cat.income")}</option></Select></FormField>
      <FormField label={t("settings.cat.edit.parent")}><Select disabled={saving || hasChildren} value={form.parent} onChange={(event) => change({parent: event.target.value})}><option value="">{t("settings.cat.edit.noParent")}</option>{parents.map((category) => <option key={category.id} value={category.id}>{category.display_name}</option>)}</Select></FormField>
      {hasChildren && <small className="ui-field--full">{t("settings.cat.edit.hasChildren")}</small>}
      <label>{t("settings.cat.edit.color")}<input type="color" disabled={saving} value={form.color} onChange={(event) => change({color: event.target.value})} /></label>
      <FormField label={t("settings.cat.edit.icon")}><Input type="text" name="category_icon" autoComplete="off" disabled={saving} value={form.icon} onChange={(event) => change({icon: event.target.value})} placeholder={t("settings.cat.edit.iconPlaceholder")} /></FormField>
      <label className="check-row"><input type="checkbox" disabled={saving} checked={form.exclude_from_analytics} onChange={(event) => change({exclude_from_analytics: event.target.checked})} />{t("settings.cat.edit.exclude")}</label>
      <Button variant="primary" fullWidth type="submit" disabled={!valid} aria-disabled={saving || !valid} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>
        <Save aria-hidden="true" /> {t(saving ? "settings.cat.edit.saving" : "settings.cat.edit.save")}
      </Button>
    </form>
  </ActionSheet>;
}
