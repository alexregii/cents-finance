import {useCallback, useState, type FormEvent} from "react";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import type {Account} from "../../shared/model/accounts";
import {accountsApi} from "./api";
import {t} from "../../shared/i18n/catalog";

const emptyAccount = {name: "", kind: "checking", opening_balance: "0", color: "#3478f6", active: true};
type AccountForm = typeof emptyAccount;

function accountForm({name, kind, opening_balance, color, active}: Account): AccountForm {
  return {name, kind, opening_balance: String(opening_balance), color, active};
}

export function useAccountEditor(refresh: () => Promise<void>, setStatus: (value: string) => void) {
  const [target, setTarget] = useState<Account | "new" | null>(null);
  const [drafts, setDrafts] = useState<Record<string, AccountForm>>({});
  const [saving, save, isSaving] = useAsyncAction();
  const [error, setError] = useState("");
  const [createdId, setCreatedId] = useState<number | null>(null);
  const editing = target && target !== "new" ? target : null;
  const key = editing?.id ?? "new";
  const form = drafts[key] ?? (editing ? accountForm(editing) : emptyAccount);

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
      setStatus(t(editing ? "accounts.updated" : "accounts.created"));
      submitted.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
      await refresh().catch((reason) => setError(t("accounts.savedRefreshError", {error: errorMessage(reason, t("accounts.tryAgain"))})));
    });
  };

  return {editing, opened: target !== null, form, open, close, change, submit, saving, error, createdId, clearCreated};
}
