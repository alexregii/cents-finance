import {toLedgerItem} from "../../shared/adapters/transactionLedgerItem";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import type {BootstrapPayload, OptionsPayload} from "../../shared/model/bootstrap";
import type {Transaction} from "../../shared/model/transactions";
import {transactionsApi as api} from "./api";
import {TransactionForm} from "./TransactionForm";
import {TransactionAllocationForm} from "./TransactionAllocationEditor";
import {TransferForm} from "./TransferForm";
import {emptyTransaction, transactionFormData, transactionToInput} from "./transactionModel";
import {useI18n} from "../../shared/i18n/catalog";

type Editor = "manual" | "transfer" | "allocation";

export type Composers = {
  status?: string;
  manual?: {editing?: Transaction};
  transfer?: symbol;
  allocation?: {movement: Transaction; key: number};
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
  const {manual, allocation, transfer} = composers;
  const {accounts} = bootstrap;
  const editing = manual?.editing;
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
  const current = editing ?? allocation?.movement;
  const categories = [...bootstrap.categories];
  for (const part of current?.allocations?.length ? current.allocations : [current]) {
    const category = part?.category;
    if (category && !categories.some(({id}) => id === category.id)) {
      categories.push({...category, active: false, display_name: `${category.display_name}${t("tx.inactiveSuffix")}`});
    }
  }
  const initial = editing ? transactionToInput(editing) : emptyTransaction(String(accounts[0]?.id || ""));

  return (
    <>
      {allocation ? <ActionSheet className="composer-panel transaction-composer-open" title={t("tx.splitCategories")}
        onClose={() => close("allocation")}>
        <TransactionAllocationForm
          key={allocation.key}
          movement={allocation.movement}
          categories={categories}
          onSave={async (allocations, expectedRevision) => {
            await api.updateTransaction(allocation.movement.id, {allocations, expected_allocation_revision: expectedRevision});
            await saved("allocation", t("tx.allocUpdated"));
          }}
          onCancel={() => close("allocation")}
        />
      </ActionSheet> : null}

      {manual ? <ActionSheet className="composer-panel transaction-composer-open" title={t(editing ? "tx.editMovement" : "tx.manualMovement")}
        icon={editing && <MovementIllustration kind={toLedgerItem(editing).illustration} />} onClose={() => close("manual")}>
        <TransactionForm
          key={editing?.id ?? "manual-create"}
          onCancel={() => close("manual")}
          title={t(editing ? "tx.editMovement" : "tx.addIncomeOrExpense")}
          submitLabel={t(editing ? "tx.saveChanges" : "tx.saveMovement")}
          accounts={editing && !editing.account.active ? [...accounts, editing.account] : accounts}
          categories={categories}
          refundCandidates={options.refund_candidates}
          initial={initial}
          onSubmit={async (input) => {
            if (editing) {
              // An existing tag can itself contain a comma.
              const {tag_names, ...fields} = input;
              const patch = tag_names === initial.tag_names ? fields : input;
              await api.updateTransaction(editing.id, input.attachment ? transactionFormData(patch) : patch);
            } else if (input.attachment) await api.createTransactionWithAttachment(transactionFormData(input));
            else await api.createTransaction(input);
            await saved("manual", t(editing ? "tx.updated" : "tx.created"));
          }}
        />
      </ActionSheet> : null}

      {transfer ? <ActionSheet className="composer-panel transaction-composer-open" title={t("tx.transfers")}
        icon={<MovementIllustration kind="shift" />} onClose={() => close("transfer")}>
        <TransferForm accounts={accounts} onCancel={() => close("transfer")} onSubmit={async (input) => {
          await api.createTransfer(input);
          await saved("transfer", t("tx.transferSaved"));
        }} />
      </ActionSheet> : null}
    </>
  );
}
