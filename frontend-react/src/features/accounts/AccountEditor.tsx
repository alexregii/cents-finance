import {useCallback, useRef, useState, type FormEvent} from "react";
import {Save} from "lucide-react";
import {useDesktop} from "../../shared/hooks/useDesktop";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import type {Account} from "../../shared/model/accounts";
import {accountsApi} from "./api";
import {t, useI18n} from "../../shared/i18n/catalog";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {Button} from "../../ui/controls/Button";
import {DecimalInput, FormField, Input, Select} from "../../ui/controls/FormField";

const emptyAccount = {name: "", kind: "checking", opening_balance: "0", color: "#3478f6", active: true};
type AccountForm = typeof emptyAccount;

function accountForm({name, kind, opening_balance, color, active}: Account): AccountForm {
  return {name, kind, opening_balance: String(opening_balance), color, active};
}

export function useAccountEditor(refresh: () => Promise<void>, setStatus: (value: string) => void) {
  const desktop = useDesktop();
  const [target, setTarget] = useState<Account | "new" | null>(null);
  const [drafts, setDrafts] = useState<Record<string, AccountForm>>({});
  const [saving, save, isSaving] = useAsyncAction();
  const [error, setError] = useState("");
  const [createdId, setCreatedId] = useState<number | null>(null);
  const editing = target && target !== "new" ? target : null;
  const key = editing?.id ?? "new";
  const form = drafts[key] ?? (editing ? accountForm(editing) : emptyAccount);
  const nameInput = useRef<HTMLInputElement>(null);
  // The server counts Unicode code points after trimming, not UTF-16 units.
  const nameLength = Array.from(form.name.trim()).length;
  const nameError = nameLength > 80 ? t("accounts.nameTooLong")
    : form.name && !nameLength ? t("accounts.nameBlank") : "";

  const clearCreated = useCallback(() => setCreatedId(null), []);
  const open = useCallback((account?: Account) => {
    if (isSaving()) return;
    setError("");
    setTarget(account ?? "new");
  }, [isSaving]);

  const close = () => {
    if (isSaving()) return;
    setError("");
    setTarget(null);
  };
  const change = (patch: Partial<AccountForm>) => {
    setDrafts((current) => ({...current, [key]: {...(current[key] ?? form), ...patch}}));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (nameError) {
      // The first field can be behind the sheet's sticky heading at high zoom.
      nameInput.current?.focus({preventScroll: true});
      const sheet = event.currentTarget.closest("dialog");
      if (sheet) sheet.scrollTop = 0;
      return;
    }
    const submitted = event.currentTarget;
    return save(async () => {
      setError("");
      setStatus("");
      try {
        if (editing) await accountsApi.updateAccount(editing.id, form);
        else setCreatedId((await accountsApi.createAccount(form)).account.id);
      } catch (reason) {
        setError(errorMessage(reason, t("accounts.saveError")));
        return;
      }
      setDrafts(({[key]: saved, ...remaining}) => remaining);
      setTarget(null);
      setStatus(t(desktop && editing?.active && !form.active ? "accounts.deactivated" : editing ? "accounts.updated" : "accounts.created"));
      submitted.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
      await refresh().catch((reason) => setError(t("accounts.savedRefreshError", {error: errorMessage(reason, t("accounts.tryAgain"))})));
    });
  };

  return {editing, opened: target !== null, form, nameInput, nameError, open, close, change, submit, saving, error, createdId, clearCreated};
}

export function AccountEditor({editor}: {editor: ReturnType<typeof useAccountEditor>}) {
  const {t: tr} = useI18n();
  const {form, saving: savingAccount} = editor;
  return <ActionSheet title={tr(editor.editing ? "accounts.editAccount" : "accounts.newManualAccount")} closeLabel={tr("accounts.closeEditor")} onClose={editor.close}>
    <form id="accounts-manual-form" className="entry-form" aria-busy={savingAccount || undefined} onSubmit={editor.submit}>
      <FormField label={tr("accounts.name")} className="account-name-field" fullWidth>
        <Input ref={editor.nameInput} type="text" required value={form.name} readOnly={savingAccount}
          aria-label={tr("accounts.name")} aria-invalid={editor.nameError ? true : undefined}
          aria-describedby={editor.nameError ? "account-name-error" : undefined}
          onChange={(event) => editor.change({name: event.target.value})} />
        {editor.nameError && <span id="account-name-error" className="field-error" role="alert">{editor.nameError}</span>}
      </FormField>
      <FormField label={tr("accounts.type")}>
        <Select value={form.kind} disabled={savingAccount} onChange={(event) => editor.change({kind: event.target.value})}>
          <option value="checking">{tr("accounts.checking")}</option>
          <option value="savings">{tr("accounts.savings")}</option>
        </Select>
      </FormField>
      <FormField label={tr("accounts.openingBalance")}>
        <DecimalInput range="signed" value={form.opening_balance} readOnly={savingAccount} onChange={(event) => editor.change({opening_balance: event.target.value})} />
      </FormField>
      <label>
        {tr("accounts.color")}
        <input type="color" disabled={savingAccount} value={form.color} onChange={(event) => editor.change({color: event.target.value})} />
      </label>
      <label className="check-row">
        <input type="checkbox" disabled={savingAccount} checked={form.active} onChange={(event) => editor.change({active: event.target.checked})} />
        {tr("accounts.activeAccount")}
      </label>
      <p className="account-form-note" role={editor.error ? "alert" : undefined}>
        {editor.error || tr("accounts.totalBalanceNote")}
      </p>
      <Button aria-label={tr("accounts.saveAccount")} variant="primary" fullWidth type="submit" aria-disabled={savingAccount || undefined} aria-busy={savingAccount || undefined} onClick={(event) => event.currentTarget.focus({preventScroll: true})}>
        <Save aria-hidden="true" /> {tr(savingAccount ? "accounts.savingAccount" : "accounts.saveAccount")}
      </Button>
    </form>
  </ActionSheet>;
}
