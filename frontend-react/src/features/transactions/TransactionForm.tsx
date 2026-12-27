import {useContext, useId, useState} from "react";
import {areAmountsPrivate, displayEuro, euro} from "../../format";
import {MoneyAmountPrivacy} from "../../ui/finance/MoneyAmount";
import {TextButton} from "../../ui/controls/Button";
import {Select} from "../../ui/controls/FormField";
import {ApiError} from "../../shared/api/client";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import type {Account} from "../../shared/model/accounts";
import type {Category} from "../../shared/model/categories";
import type {RefundCandidate} from "../../shared/model/bootstrap";
import type {Transaction} from "../../shared/model/transactions";
import type {TransactionInput} from "./types";
import {transactionToInput, validateTransactionDraft} from "./transactionModel";
import {changeTransactionEditorKind, prepareEditorAccounts, prepareEditorCategories, prepareRefundCandidates} from "../../shared/model/transactionEditorOptions";
import {TransactionEditor, type TransactionEditorErrors, type TransactionEditorInput} from "../../ui/finance/TransactionEditor";
import {allocationDraftsFrom, allocationPayload, allocationSumError, TransactionAllocationEditor, type AllocationDraft} from "./TransactionAllocationEditor";
import {useI18n} from "../../shared/i18n/catalog";

type TransactionFormProps = {
  title: string;
  submitLabel: string;
  accounts: Account[];
  categories: Category[];
  refundCandidates: RefundCandidate[];
  initial: TransactionInput;
  repeating?: boolean;
  onCancel?: () => void;
  onSubmit: (input: TransactionInput & {attachment?: File | null}) => Promise<void>;
};

export function TransactionForm({title, submitLabel, accounts, categories, refundCandidates, initial, repeating, onSubmit, onCancel}: TransactionFormProps) {
  const {t} = useI18n();
  const [input, setInput] = useState(initial);
  const [revealDraft, setRevealDraft] = useState(false);
  const [attachment, setAttachment] = useState<File | null>(null);
  const [saving, save] = useAsyncAction();
  const [feedback, setFeedback] = useState<{message?: string; fields?: TransactionEditorErrors; current?: Transaction}>({});
  // Legacy movements keep a single implicit category until the user edits the split.
  const [parts, setParts] = useState<AllocationDraft[] | null>(() => initial.allocations?.length ? allocationDraftsFrom(initial) : null);
  const [touched, setTouched] = useState(false);
  const allocations = parts ?? [{category_id: input.category, amount: input.amount}];
  const staleCategory = repeating && allocations.some(part => part.category_id &&
    !categories.some(c => c.active && c.kind === input.kind && String(c.id) === part.category_id));
  const problem = staleCategory ? t("tx.replaceCategory") : allocationSumError(input.amount, allocations);
  const editorAccounts = prepareEditorAccounts(accounts, Number(input.account) || undefined);
  const privateAmounts = useContext(MoneyAmountPrivacy) || areAmountsPrivate();
  const editorCategories = prepareEditorCategories(categories);
  const categoryErrorId = useId();
  const categoryError = staleCategory ? problem : feedback.fields?.category?.join(" ");

  const changeField = (field: keyof TransactionEditorInput, value: string) => {
    if (field === "kind") {
      if (value !== "income" && value !== "expense") return;
      setInput({...changeTransactionEditorKind(input, value), kind: value});
      if (parts) setParts(parts.map((part) => ({...part, category_id: ""})));
    } else {
      setInput({...input, [field]: value});
      if (field === "amount" && parts?.length === 1) setParts([{...parts[0], amount: value}]);
    }
    setTouched(true);
  };

  const handleSubmit = async () => {
    const fields = validateTransactionDraft(input);
    if (repeating && !accounts.some(account => account.active && String(account.id) === input.account)) {
      fields.account = [t("tx.valid.accountRequired")];
    }
    if (staleCategory && !parts) fields.category = [problem];
    else if (!parts && problem && !fields.amount) fields.amount = [problem];
    setFeedback({fields});
    if (Object.keys(fields).length) return;
    if (problem) {
      setTouched(true);
      return;
    }
    await save(async () => {
      try {
        await onSubmit({
          ...input,
          category: allocations.length === 1 ? allocations[0].category_id : "",
          allocations: parts ? allocationPayload(parts) : undefined,
          expected_allocation_revision: parts ? input.expected_allocation_revision : undefined,
          attachment,
        });
      } catch (error) {
        setFeedback({
          message: errorMessage(error, t("tx.saveError")),
          fields: error instanceof ApiError ? error.errors : undefined,
          current: error instanceof ApiError && error.code === "write_stale"
            ? (error.payload as {current?: Transaction})?.current : undefined,
        });
      }
    });
  };

  let submitError = feedback.message;
  if (feedback.current) {
    const current = transactionToInput(feedback.current);
    const labels = [
      ["kind", "tx.type"], ["amount", "tx.allocAmount"], ["account", "planning.forms.account"],
      ["date", "tx.date"], ["description", "tx.concept"], ["category", "tx.categoryLabel"],
      ["notes", "tx.notes"], ["refund_for", "stats.refunds"], ["expected_allocation_revision", "tx.allocLabel"],
    ] as const;
    const changed = labels.filter(([key]) => initial[key] !== current[key]).map(([,label]) => t(label));
    submitError = [feedback.message, t("tx.savedVersion"), current.description,
      displayEuro(feedback.current.amount, privateAmounts), changed.length ? t("tx.savedChanges") : "", changed.join(", ")]
      .filter(Boolean).join(" · ");
  }

  if (repeating && privateAmounts && !revealDraft) {
    return <TextButton data-initial-focus onClick={() => setRevealDraft(true)}>{t("tx.showDraft")}</TextButton>;
  }
  return <TransactionEditor
    autoFocusAmount={revealDraft}
    title={title}
    onCancel={onCancel}
    submitLabel={submitLabel}
    input={input}
    accounts={onCancel && !privateAmounts ? editorAccounts.map((account) => typeof account.balance === "number"
      ? {...account, name: `${account.name} · ${euro(account.balance)}`} : account) : editorAccounts}
    categoriesByKind={editorCategories}
    refundCandidates={prepareRefundCandidates(refundCandidates)}
    errors={feedback.fields}
    submitError={submitError}
    saving={saving}
    attachment={attachment}
    showAttachment
    categoryEditor={onCancel && !parts ? <div className="transaction-single-category full">
      <label>{t("tx.categoryLabel")}
        <Select name="category" value={input.category} disabled={saving} aria-invalid={categoryError ? true : undefined}
          aria-describedby={categoryError ? categoryErrorId : undefined} onChange={(event) => changeField("category", event.currentTarget.value)}>
          <option value="">{t("tx.uncategorized")}</option>
          {categories.filter((category) => category.kind === input.kind).map((category) =>
            <option key={category.id} value={category.id} disabled={!category.active}>{category.display_name}</option>)}
        </Select>
        {categoryError && <small id={categoryErrorId} className="field-error" role="alert">{categoryError}</small>}
      </label>
      {input.refund_for && <p className="ui-transaction-editor__field-hint">{t("tx.refundHint")}</p>}
      <TextButton disabled={saving} onClick={() => setParts(allocations)}>{t("tx.splitCategories")}</TextButton>
    </div> : <TransactionAllocationEditor
      autoFocus={Boolean(onCancel && !initial.allocations?.length)}
      kind={input.kind}
      total={input.amount}
      categories={categories}
      allocations={allocations}
      linkedRefund={Boolean(input.refund_for)}
      disabled={saving}
      feedback={staleCategory || touched ? problem : ""}
      onChange={(next) => {setParts(next); setTouched(true);}}
    />}
    onChange={changeField}
    onAttachmentChange={setAttachment}
    onSubmit={handleSubmit}
  />;
}
