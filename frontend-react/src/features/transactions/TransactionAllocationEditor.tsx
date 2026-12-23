import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {useRef, useState, type FormEvent} from "react";
import {X} from "lucide-react";
import {errorMessage} from "../../shared/lib/errors";
import type {Category} from "../../shared/model/categories";
import type {Transaction} from "../../shared/model/transactions";
import {Button, IconButton, TextButton} from "../../ui/controls/Button";
import {DecimalInput, FormField, Select} from "../../ui/controls/FormField";
import {t, useI18n} from "../../shared/i18n/catalog";

export type AllocationDraft = {category_id: string; amount: string};
export type AllocationPayload = Array<{category_id: number | null; amount: string}>;

export function allocationDraftsFrom(transaction: {
  amount: number | string;
  category: Category | null | string;
  allocations?: Array<{category?: Category | null; category_id?: number | null; amount: number | string}>;
}): AllocationDraft[] {
  if (transaction.allocations?.length) {
    return transaction.allocations.map((item) => {
      const categoryId = "category_id" in item ? item.category_id : item.category?.id ?? null;
      return {category_id: categoryId === null ? "" : String(categoryId), amount: typeof item.amount === "number" ? item.amount.toFixed(2) : item.amount};
    });
  }
  const categoryId = typeof transaction.category === "string" ? transaction.category : transaction.category ? String(transaction.category.id) : "";
  return [{category_id: categoryId, amount: typeof transaction.amount === "number" ? transaction.amount.toFixed(2) : transaction.amount}];
}

export function allocationSumError(total: string, allocations: AllocationDraft[]) {
  const cents = (value: string) => {
    if (!/^(?:\d+|\d*\.\d{1,2})$/.test(value)) return null;
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole || "0") * 100n + BigInt(fraction.padEnd(2, "0"));
  };
  const totalCents = cents(total);
  const partCents = allocations.map((item) => cents(item.amount));
  if (totalCents === null || totalCents <= 0n) return t("tx.allocPositiveTotal");
  if (!allocations.length || partCents.some((part) => part === null || part <= 0n)) return t("tx.allocPositivePart");
  if (new Set(allocations.map((item) => item.category_id)).size !== allocations.length) return t("tx.allocDuplicateCat");
  if (partCents.reduce<bigint>((sum, part) => sum + (part || 0n), 0n) !== totalCents) return t("tx.allocMismatch");
  return "";
}

export function allocationPayload(allocations: AllocationDraft[]): AllocationPayload {
  return allocations.map((item) => ({category_id: item.category_id ? Number(item.category_id) : null, amount: item.amount}));
}

export function TransactionAllocationEditor({kind, total, categories, allocations, linkedRefund = false, disabled = false, feedback = "", autoFocus, onChange}: {
  kind: "income" | "expense";
  total: string;
  categories: Category[];
  allocations: AllocationDraft[];
  linkedRefund?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  feedback?: string;
  onChange: (allocations: AllocationDraft[]) => void;
}) {
  const {t: tr} = useI18n();
  const categoryOptions = categories.filter((category) => category.kind === kind);
  const focusIndex = useRef<number | null>(autoFocus ? 0 : null);
  const addPart = () => {
    focusIndex.current = allocations.length;
    onChange([...allocations, {category_id: "", amount: ""}]);
  };
  const removePart = (index: number) => {
    focusIndex.current = Math.min(index, allocations.length - 2);
    onChange(allocations.filter((_, itemIndex) => itemIndex !== index));
  };
  return <section className="transaction-allocation-editor ui-transaction-editor__full full" aria-label={tr("tx.allocLabel")}>
    <div className="transaction-allocation-editor__heading">
      <p>{tr(linkedRefund ? "tx.allocLinkedDesc" : "tx.allocDesc")}</p>
    </div>
    <ol className="transaction-allocation-editor__list">
      {allocations.map((part, index) => {
        const selectedCategoryIds = new Set(allocations.filter((_, otherIndex) => otherIndex !== index).map((item) => item.category_id));
        return <li className="transaction-allocation-editor__row" key={index}>
          <FormField label={tr("tx.categoryLabel")}>
            <Select aria-label={tr("tx.allocCategoryPart", {index: index + 1})}  ref={(control) => {
              if (!control || focusIndex.current !== index) return;
              focusIndex.current = null;
              control.focus();
            }} value={part.category_id} disabled={disabled} onChange={(event) => onChange(allocations.map((item, itemIndex) => itemIndex === index ? {...item, category_id: event.target.value} : item))}>
              <option value="">{tr("tx.uncategorized")}</option>
              {categoryOptions.filter((category) => !selectedCategoryIds.has(String(category.id))).map((category) => (
                <option key={category.id} value={category.id} disabled={!category.active}>{category.display_name}</option>
              ))}
            </Select>
          </FormField>
          <FormField label={tr("tx.allocAmount")}>
            <DecimalInput aria-label={tr("tx.allocAmountPart", {index: index + 1})}  className="money-input" range="positive" value={part.amount} disabled={disabled} onChange={(event) => onChange(allocations.map((item, itemIndex) => itemIndex === index ? {...item, amount: event.target.value} : item))} />
          </FormField>
          {allocations.length > 1 ? <IconButton variant="subtle" aria-label={tr("tx.allocRemovePart", {index: index + 1})} disabled={disabled} onClick={() => removePart(index)}><X aria-hidden="true" /></IconButton> : null}
        </li>;
      })}
    </ol>
    <div className="transaction-allocation-editor__footer">
      <Button variant="secondary" disabled={disabled || allocations.length >= 20} onClick={addPart}>{tr("tx.allocAddPart")}</Button>
      {total && allocations.length ? <p className="transaction-allocation-editor__total">
        <span>{tr("tx.allocDistributed")}</span>
        <strong className="money"><MoneyAmount value={allocations.reduce((sum, part) => sum + (Number(part.amount) || 0), 0)} tone="inherit" animated={false} /></strong>
        <span>{tr("tx.allocOf")}</span>
        <strong className="money"><MoneyAmount value={Number(total) || 0} tone="inherit" animated={false} /></strong>
      </p> : null}
    </div>
    {feedback ? <p className="transaction-allocation-editor__feedback" role="alert">{feedback}</p> : null}
  </section>;
}

export function TransactionAllocationForm({movement, categories, onSave, onCancel}: {
  movement: Transaction;
  categories: Category[];
  onSave: (allocations: AllocationPayload, expectedRevision: number) => Promise<void>;
  onCancel: () => void;
}) {
  const {t: tr} = useI18n();
  const [allocations, setAllocations] = useState(() => allocationDraftsFrom(movement));
  const [saving, save] = useAsyncAction();
  const [touched, setTouched] = useState(false);
  const [failure, setFailure] = useState("");
  const problem = allocationSumError(movement.amount.toFixed(2), allocations);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTouched(true);
    if (problem) return;
    await save(async () => {
      setFailure("");
      try {
        await onSave(allocationPayload(allocations), movement.allocation_revision ?? 0);
      } catch (error) {
        setFailure(errorMessage(error, t("tx.allocSaveError")));
      }
    });
  };
  return <form className="entry-form transaction-allocation-form" aria-busy={saving} onSubmit={submit}>
    <p className="transaction-allocation-form__movement full">{movement.description}</p>
    <TransactionAllocationEditor
      kind={movement.kind === "income" ? "income" : "expense"}
      total={movement.amount.toFixed(2)}
      categories={categories}
      allocations={allocations}
      linkedRefund={Boolean(movement.refund_for_id)}
      disabled={saving}
      feedback={failure || (touched ? problem : "")}
      onChange={(next) => {setAllocations(next); setTouched(true); setFailure("");}}
    />
    <div className="ui-sheet__actions full">
      <TextButton disabled={saving} onClick={onCancel}>{tr("common.cancel")}</TextButton>
      <Button variant="primary" type="submit" aria-disabled={saving || undefined} aria-busy={saving || undefined}>{tr(saving ? "tx.saving" : "tx.allocSave")}</Button>
    </div>
  </form>;
}
