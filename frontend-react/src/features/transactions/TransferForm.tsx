import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useId, useState} from "react";
import {ApiError} from "../../shared/api/client";
import {ErrorBanner} from "../../shared/components/ui";
import {errorMessage} from "../../shared/lib/errors";
import {useI18n} from "../../shared/i18n/catalog";
import type {Account} from "../../shared/model/accounts";
import type {TransferInput} from "./types";
import {todayInputValue} from "../../format";
import {Button, TextButton} from "../../ui/controls/Button";
import {DecimalInput, FormField, Input, Select, Textarea} from "../../ui/controls/FormField";

export function TransferForm({
  ref, accounts,
  onSubmit,
  onCancel,
}: {
  ref?: React.Ref<HTMLFormElement>;
  accounts: Account[];
  onSubmit: (input: TransferInput) => Promise<void>;
  onCancel: () => void;
}) {
  const {t} = useI18n();
  const [saving, save] = useAsyncAction();
  const [failure, setFailure] = useState<{message: string; fields?: Record<string, string[]>}>();
  const formId = useId();
  function field(name: keyof TransferInput) {
    const error = failure?.fields?.[name]?.join(" ");
    const errorId = error ? `${formId}-${name}-error` : undefined;
    return {
      label: {error, errorId},
      control: {name, disabled: saving, "aria-invalid": Boolean(error) || undefined, "aria-describedby": errorId},
    };
  }
  const source = field("source_account");
  const target = field("target_account");
  const amount = field("amount");
  const date = field("date");
  const description = field("description");
  const notes = field("notes");
  const activeAccounts = accounts.filter((item) => item.active);
  const accountOptions = activeAccounts.map((account) => (
    <option key={account.id} value={account.id}>{account.name}</option>
  ));

  return (
    <form ref={ref}
      className="entry-form transaction-transfer-form"
      aria-label={t("tx.transferFormLabel")}
      autoComplete="off"
      aria-busy={saving}
      onSubmit={async (event) => {
        event.preventDefault();
        await save(async () => {
          event.currentTarget.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus({preventScroll: true});
          setFailure(undefined);
          const data = new FormData(event.currentTarget);
          try {
            await onSubmit({
              source_account: String(data.get("source_account") ?? ""),
              target_account: String(data.get("target_account") ?? ""),
              amount: String(data.get("amount") ?? ""),
              date: String(data.get("date") ?? ""),
              description: String(data.get("description") ?? ""),
              notes: String(data.get("notes") ?? ""),
            });
          } catch (error) {
            setFailure({
              message: errorMessage(error, t("tx.transferSaveError")),
              fields: error instanceof ApiError ? error.errors : undefined,
            });
          }
        });
      }}
    >
      {activeAccounts.length < 2 && <p className="full" role="status">{t("tx.transferNeedTwo")}</p>}
      {failure ? <div className="full"><ErrorBanner message={failure.message} /></div> : null}
      <FormField label={t("tx.origin")} {...source.label}>
        <Select {...source.control} required defaultValue={activeAccounts[0]?.id ?? ""}>
          {/* Removing a selected account must not silently pick a different source. */}
          <option value="" hidden>{t("tx.selectAccount")}</option>
          {accountOptions}
        </Select>
      </FormField>
      <FormField label={t("tx.destination")} {...target.label}>
        <Select {...target.control} required defaultValue={activeAccounts[1]?.id ?? ""}>
          <option value="">{t("tx.selectAccount")}</option>
          {accountOptions}
        </Select>
      </FormField>
      <FormField label={t("tx.allocAmount")} {...amount.label}>
        <DecimalInput {...amount.control} range="positive" required />
      </FormField>
      <FormField label={t("tx.date")} {...date.label}>
        <Input {...date.control} type="date" required defaultValue={todayInputValue()} />
      </FormField>
      <FormField label={t("tx.concept")} fullWidth {...description.label}>
        <Input {...description.control} type="text" required defaultValue={t("tx.transferDefaultDesc")} />
      </FormField>
      <FormField label={t("tx.notes")} fullWidth {...notes.label}>
        <Textarea {...notes.control} rows={2} />
      </FormField>
      <div className="ui-sheet__actions full">
        <TextButton disabled={saving} onClick={onCancel}>{t("common.cancel")}</TextButton>
        <Button variant="primary" type="submit" disabled={activeAccounts.length < 2} aria-disabled={saving || undefined} aria-busy={saving || undefined}>
          {t(saving ? "tx.registering" : "tx.registerTransfer")}
        </Button>
      </div>
    </form>
  );
}
