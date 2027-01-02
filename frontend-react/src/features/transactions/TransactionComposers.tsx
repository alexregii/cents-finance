import {useRef, useState} from "react";
import {useDesktop} from "../../shared/hooks/useDesktop";
import {Button} from "../../ui/controls/Button";
import {ApiError} from "../../shared/api/client";
import {toLedgerItem} from "../../shared/adapters/transactionLedgerItem";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import type {BootstrapPayload, OptionsPayload} from "../../shared/model/bootstrap";
import type {Transaction} from "../../shared/model/transactions";
import {transactionsApi as api} from "./api";
import {TransactionForm} from "./TransactionForm";
import {TransactionAllocationForm} from "./TransactionAllocationEditor";
import {TransferForm} from "./TransferForm";
import {emptyTransaction, repeatedExpense, transactionFormData, transactionToInput} from "./transactionModel";
import {useI18n} from "../../shared/i18n/catalog";

type Editor = "manual" | "transfer" | "allocation";

export type Composers = {
  status?: string;
  manual?: {date?: string; editing?: Transaction; repeat?: Transaction; key: string};
  transfer?: string;
  allocation?: {movement: Transaction; key: string};
};

export function TransactionComposers({
  options, bootstrap, composers, close, refresh,
}: {
  options: OptionsPayload;
  bootstrap: BootstrapPayload;
  composers: Composers;
  close: (editor: Editor, message?: string) => void;
  refresh: () => Promise<void>;
}) {
  const {t} = useI18n();
  const desktop = useDesktop();
  const transferForm = useRef<HTMLFormElement>(null);
  const [discard, setDiscard] = useState(false);
  function cancelTransfer() {
    const form = transferForm.current;
    if (desktop && form) {
      if (form.getAttribute("aria-busy") === "true") return;
      const changed = Array.from(form.elements).some(field => {
        if (field instanceof HTMLSelectElement) return Array.from(field.options).some(option => option.selected !== option.defaultSelected);
        return (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.value !== field.defaultValue;
      });
      if (changed) return setDiscard(true);
    }
    close("transfer");
  }
  const {manual, allocation, transfer} = composers;
  const {accounts} = bootstrap;
  const editing = manual?.editing;
  // Refresh the list behind a conflicted editor. Its original data, revision
  // and key stay together until the user closes it or a save is acknowledged.
  const confirm = async <T extends {ok: true},>(request: Promise<T>) => {
    try {
      const result = await request;
      if (!result?.ok) throw new Error(t("tx.writeUncertain"));
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) void refresh().catch(() => undefined);
      if (error instanceof TypeError) throw new Error(t("tx.writeUncertain"));
      throw error;
    }
  };
  const saved = async (editor: Editor, message: string) => {
    try {
      await refresh();
      close(editor, message);
    } catch {
      close(editor, editor === "allocation"
        ? t("tx.allocSavedRefreshError")
        : t("tx.savedRefreshError", {message}));
    }
  };
  if (!manual && !transfer && !allocation) return null;
  const current = editing ?? manual?.repeat ?? allocation?.movement;
  const categories = [...bootstrap.categories];
  for (const part of current?.allocations?.length ? current.allocations : [current]) {
    const category = part?.category;
    if (category && !categories.some(({id}) => id === category.id)) {
      categories.push({...category, active: false, display_name: `${category.display_name}${t("tx.inactiveSuffix")}`});
    }
  }
  const initial = editing ? transactionToInput(editing) : manual?.repeat
    ? repeatedExpense(manual.repeat, accounts)
    : emptyTransaction(String(accounts[0]?.id || ""), manual?.date);

  return (
    <>
      {allocation ? <ActionSheet className="composer-panel transaction-composer-open" title={t("tx.splitCategories")}
        onClose={() => close("allocation")}>
        <TransactionAllocationForm
          key={allocation.key}
          movement={allocation.movement}
          categories={categories}
          onSave={async (allocations, expectedRevision) => {
            await confirm(api.updateTransaction(allocation.movement.id, {
              idempotency_key: allocation.key, expected_revision: allocation.movement.edit_revision,
              allocations, expected_allocation_revision: expectedRevision,
            }));
            await saved("allocation", t("tx.allocUpdated"));
          }}
          onCancel={() => close("allocation")}
        />
      </ActionSheet> : null}

      {manual ? <ActionSheet className="composer-panel transaction-composer-open" title={t(editing ? "tx.editMovement" : manual.repeat ? "tx.repeatExpense" : "tx.manualMovement")}
        icon={editing && <MovementIllustration kind={toLedgerItem(editing).illustration} />} onClose={() => close("manual")}>
        <TransactionForm
          key={manual.key}
          onCancel={() => close("manual")}
          title={t(editing ? "tx.editMovement" : "tx.addIncomeOrExpense")}
          submitLabel={t(editing ? "tx.saveChanges" : "tx.saveMovement")}
          accounts={editing && !editing.account.active ? [...accounts, editing.account] : accounts}
          categories={categories}
          refundCandidates={options.refund_candidates}
          initial={initial}
          repeating={Boolean(manual.repeat)}
          onSubmit={async (input) => {
            const data = {...input, idempotency_key: manual.key};
            if (editing) {
              // An existing tag can itself contain a comma.
              const {tag_names, ...fields} = data;
              const patch = {...(tag_names === initial.tag_names ? fields : data), expected_revision: editing.edit_revision};
              const result = await confirm(api.updateTransaction(editing.id, input.attachment ? transactionFormData(patch) : patch));
              await saved("manual", t(result.occurrence_reopened ? "tx.occurrenceReopened" : "tx.updated"));
            } else {
              const tags = manual.repeat?.tags;
              // An unchanged tag such as “bread, milk” cannot round-trip through comma splitting.
              const create = tags?.some(tag => tag.includes(",")) && data.tag_names === initial.tag_names
                ? {...data, tag_list: tags} : data;
              await confirm(input.attachment ? api.createTransactionWithAttachment(transactionFormData(create)) : api.createTransaction(create));
              await saved("manual", t("tx.created"));
            }
          }}
        />
      </ActionSheet> : null}

      {transfer ? <ActionSheet className="composer-panel transaction-composer-open" title={t("tx.transfers")}
        icon={<MovementIllustration kind="shift" />} onClose={cancelTransfer}>
        <TransferForm ref={transferForm} accounts={accounts} onCancel={cancelTransfer} onSubmit={async (input) => {
          await confirm(api.createTransfer({...input, idempotency_key: transfer}));
          await saved("transfer", t("tx.transferSaved"));
        }} />
      </ActionSheet> : null}
      {transfer && discard && <ActionSheet title={t("tx.discardTitle")} onClose={() => setDiscard(false)}>
        <div className="ui-sheet__actions">
          <Button onClick={() => setDiscard(false)}>{t("tx.keepEditing")}</Button>
          <Button variant="danger" onClick={() => {setDiscard(false); close("transfer");}}>{t("tx.discard")}</Button>
        </div>
      </ActionSheet>}
    </>
  );
}
