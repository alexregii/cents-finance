import {type ChangeEvent, type CSSProperties, type FormEvent, type ReactNode, useId, useLayoutEffect, useRef} from "react";
import {Loader2, Save} from "lucide-react";
import {euro, formatDate} from "../../format";
import type {LedgerKind} from "./LedgerItem";
import {DecimalInput, FilePicker} from "../controls/FormField";
import {Button, TextButton} from "../controls/Button";
import {transactionKindLabels} from "./TransactionIdentity";
import {uiText, useUiLocale} from "../foundations/locale";

export type TransactionEditorKind = LedgerKind;

export type TransactionEditorInput = {
  kind: TransactionEditorKind;
  amount: string;
  account: string;
  source_account?: string;
  target_account?: string;
  date: string;
  description: string;
  category: string;
  refund_for: string;
  notes: string;
  tag_names: string;
};

export type TransactionEditorAccount = {
  id: number;
  name: string;
  disabled?: boolean;
  balance?: number;
};

export type TransactionEditorCategory = {
  id: number;
  display_name: string;
  kind: "income" | "expense";
  color: string;
};

export type TransactionEditorRefundCandidate = {
  id: number | string;
  kind: "expense";
  amount: number;
  date: string;
  description: string;
};

export type TransactionEditorErrors = Record<string, string[]>;
export type TransactionEditorField = keyof TransactionEditorInput;

const defaultKinds: readonly TransactionEditorKind[] = ["expense", "income"];

type TransactionEditorProps = {
  input: TransactionEditorInput;
  title: string;
  submitLabel: string;
  accounts: readonly TransactionEditorAccount[];
  categoriesByKind: Readonly<Record<"income" | "expense", readonly TransactionEditorCategory[]>>;
  refundCandidates?: readonly TransactionEditorRefundCandidate[];
  errors?: TransactionEditorErrors;
  submitError?: string;
  saving?: boolean;
  attachment?: File | null;
  onChange: (field: TransactionEditorField, value: string) => void;
  onAttachmentChange?: (attachment: File | null) => void;
  onSubmit: () => void | Promise<void>;
  onCancel?: () => void;
  categoryEditor?: ReactNode;
  allowedKinds?: readonly TransactionEditorKind[];
  showAttachment?: boolean;
  /** Review uses this mode after the visible fields have become inline controls. */
  secondaryOnly?: boolean;
};

export function TransactionEditor(props: TransactionEditorProps) {
  const locale = useUiLocale();
  const {input, accounts, errors, saving = false, secondaryOnly, submitError, onChange} = props;
  const {allowedKinds = defaultKinds, refundCandidates = [], attachment, showAttachment} = props;
  const inSheet = Boolean(props.onCancel);
  const hasCustomCategory = props.categoryEditor != null;
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const submitInProgressRef = useRef(false);
  const submitAnchor = useRef<{element: HTMLElement; top: number; error?: string} | null>(null);

  useLayoutEffect(() => {
    const anchor = submitAnchor.current;
    if (!anchor) return;
    if (saving) {
      if (!submitError) anchor.error = undefined;
      return;
    }
    submitAnchor.current = null;
    if (!submitError || submitError === anchor.error || !anchor.element.isConnected) return;
    const drift = anchor.element.getBoundingClientRect().top - anchor.top;
    const scroller = anchor.element.closest("dialog") ?? document.scrollingElement;
    if (Math.abs(drift) > 0.5 && scroller) scroller.scrollTop += drift;
  }, [saving, submitError]);

  useLayoutEffect(() => {
    if (saving || !errors) return;
    const invalid = Object.keys(errors).filter((name) => errors[name]?.length);
    if (!invalid.length) return;
    const previousFocus = document.activeElement;
    const frame = window.requestAnimationFrame(() => {
      // Validation should never undo keyboard navigation since the response.
      if (document.activeElement !== previousFocus && document.activeElement !== document.body) return;
      // Preserve the reported order across general errors, injected fields and optional sections.
      for (const name of invalid) {
        const field = formRef.current?.elements.namedItem(name);
        if (!(field instanceof HTMLElement) || field.matches(':disabled, [type="hidden"]')) continue;
        field.focus({preventScroll: true});
        if (field.closest("dialog")) field.scrollIntoView?.({block: "nearest"});
        break;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [errors, saving, secondaryOnly, showAttachment, hasCustomCategory]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || submitInProgressRef.current) return;
    const activeElement = document.activeElement;
    submitAnchor.current = activeElement instanceof HTMLElement && event.currentTarget.contains(activeElement)
      ? {element: activeElement, top: activeElement.getBoundingClientRect().top, error: submitError}
      : null;
    submitInProgressRef.current = true;
    try {
      await props.onSubmit();
    } finally {
      submitInProgressRef.current = false;
    }
  };

  const categoryOptions = input.kind === "transfer" ? null : props.categoriesByKind[input.kind];
  const errorId = (name: string) => errors?.[name]?.length ? `${formId}-${name}-error` : undefined;

  function error(name: TransactionEditorField | "attachment") {
    const id = errorId(name);
    return id && <small id={id} className="field-error" role="alert">{errors?.[name].join(" ")}</small>;
  }

  function validation(name: TransactionEditorField | "attachment") {
    const id = errorId(name);
    return {
      disabled: saving,
      "aria-invalid": id ? true : undefined,
      "aria-describedby": id,
    };
  }

  function field(name: TransactionEditorField) {
    return {
      name,
      value: input[name] ?? "",
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => onChange(name, event.currentTarget.value),
      ...validation(name),
    };
  }

  function accountSelect(name: "account" | "source_account" | "target_account", label: string) {
    return <label>
      {label}
      <select {...field(name)} required>
        <option value="">{uiText("Selecciona cuenta", "Select account", locale)}</option>
        {accounts.map(({id, name, disabled}) => <option key={id} value={id} disabled={disabled}>{name}</option>)}
      </select>
      {error(name)}
    </label>;
  }

  function quickPick(name: "account" | "category", id: number) {
    const value = String(id);
    const selected = input[name] === value;
    return {
      "aria-pressed": selected,
      className: selected ? "selected" : "",
      onClick: () => onChange(name, value),
    };
  }

  const optionalFields = <>
      <label>
        {uiText("Etiquetas", "Tags", locale)}
        <input {...field("tag_names")} type="text" placeholder={uiText("casa, anual", "home, annual", locale)} />
        {error("tag_names")}
      </label>
      <label className="ui-transaction-editor__full full">
        {uiText("Notas", "Notes", locale)}
        <textarea {...field("notes")} rows={inSheet ? 2 : 3} />
        {error("notes")}
      </label>
      {showAttachment ? <div className="ui-transaction-editor__full full">
        <FilePicker name="attachment" label={uiText("Ticket o factura", "Receipt or invoice", locale)} prompt={uiText("Adjuntar ticket o factura", "Attach receipt or invoice", locale)} fileName={attachment?.name}
          accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
          {...validation("attachment")}
          onChange={(event) => props.onAttachmentChange?.(event.target.files?.[0] ?? null)}
        />
        {error("attachment")}
      </div> : null}
  </>;
  return (
    <form
      ref={formRef}
      className="ui-transaction-editor entry-form"
      data-transaction-editor
      aria-busy={saving || undefined}
      autoComplete="off"
      noValidate
      onSubmit={submit}
    >
      {!inSheet && <div className="ui-transaction-editor__heading full">
        <h3>{props.title}</h3>
        <p>{secondaryOnly ? uiText("Notas y etiquetas opcionales.", "Optional notes and tags.", locale) : uiText("Completa los datos del movimiento en una sola edición.", "Complete the transaction details in a single edit.", locale)}</p>
      </div>}
      {submitError ? <div className="message error" role="alert">{submitError}</div> : null}
      {!secondaryOnly ? <>
        <label className="ui-transaction-editor__kind">
          {uiText("Tipo", "Type", locale)}
          <select {...field("kind")} required>
            {allowedKinds.map((kind) => <option key={kind} value={kind}>{transactionKindLabels[kind]}</option>)}
          </select>
          {error("kind")}
        </label>
        <label>
          {uiText("Importe", "Amount", locale)}
          <DecimalInput {...field("amount")} data-initial-focus={inSheet || undefined} range="positive" required />
          {error("amount")}
        </label>
        <label>
          {uiText("Fecha", "Date", locale)}
          <input {...field("date")} type="date" required />
          {error("date")}
        </label>
        <label className="ui-transaction-editor__full full">
          {uiText("Concepto", "Description", locale)}
          <input {...field("description")} type="text" required placeholder={uiText("Ej. compra semanal", "e.g. weekly groceries", locale)} />
          {error("description")}
        </label>
        {input.kind === "transfer" ? <>
          {accountSelect("source_account", uiText("Origen", "From", locale))}
          {accountSelect("target_account", uiText("Destino", "To", locale))}
          <p className="ui-transaction-editor__field-hint full">{uiText("El traspaso mueve el importe entre dos cuentas y no afecta a ingresos ni gastos.", "Transfers move funds between two accounts without affecting income or expenses.", locale)}</p>
        </> : <>
          {accountSelect("account", uiText("Cuenta", "Account", locale))}
          {!inSheet && <div className="ui-transaction-editor__quick-picker quick-picker" role="group" aria-label={uiText("Cuentas rápidas", "Quick accounts", locale)}>
            {accounts.slice(0, 4).map((account) => (
              <button key={account.id} type="button" disabled={saving || account.disabled} {...quickPick("account", account.id)}>
                <span>{account.name}</span>
                {typeof account.balance === "number" ? <small>{euro(account.balance)}</small> : null}
              </button>
            ))}
          </div>}
        </>}
        {props.categoryEditor ?? (categoryOptions && <>
          <label>
            {uiText("Categoría", "Category", locale)}
            <select {...field("category")}>
              <option value="">{uiText("Sin categoría", "Uncategorized", locale)}</option>
              {categoryOptions.map((category) => <option key={category.id} value={category.id}>{category.display_name}</option>)}
            </select>
            {error("category")}
          </label>
          <div
            className="ui-transaction-editor__quick-picker ui-transaction-editor__quick-picker--category quick-picker category-picker ui-transaction-editor__full full"
            role="group"
            aria-label={uiText("Categorías rápidas", "Quick categories", locale)}
          >
            {categoryOptions.slice(0, 8).map((category) => (
              <button
                key={category.id}
                type="button"
                disabled={saving}
                {...quickPick("category", category.id)}
                style={{"--chip-color": category.color} as CSSProperties}
              >
                <i aria-hidden="true" />
                <span>{category.display_name}</span>
              </button>
            ))}
          </div>
        </>)}
      </> : null}
      {!secondaryOnly && input.kind === "income" ? (
        <label className="ui-transaction-editor__full full">
          {uiText("Reembolso de gasto", "Expense refund", locale)}
          <select {...field("refund_for")}>
            <option value="">{uiText("Sin gasto vinculado", "No linked expense", locale)}</option>
            {input.refund_for && !refundCandidates.some(({id}) => String(id) === input.refund_for) &&
              <option value={input.refund_for}>{uiText(`Gasto vinculado #${input.refund_for}`, `Linked expense #${input.refund_for}`, locale)}</option>}
            {refundCandidates.map((item) => (
              <option key={item.id} value={item.id}>
                {formatDate(item.date)} · {item.description} · {euro(item.amount)}
              </option>
            ))}
          </select>
          {error("refund_for")}
        </label>
      ) : null}
      {optionalFields}
      {inSheet ? <div className="ui-sheet__actions full">
        <TextButton disabled={saving} onClick={props.onCancel}>{uiText("Cancelar", "Cancel", locale)}</TextButton>
        <Button type="submit" variant="primary" aria-disabled={saving || undefined} aria-busy={saving || undefined}>
          {saving ? uiText("Guardando…", "Saving…", locale) : props.submitLabel}
        </Button>
      </div> : <Button variant="primary" fullWidth className="ui-transaction-editor__full full" type="submit" aria-disabled={saving || undefined} aria-busy={saving || undefined}>
        {saving ? <Loader2 aria-hidden="true" className="spin" /> : <Save aria-hidden="true" />}
        {saving ? uiText("Guardando…", "Saving…", locale) : props.submitLabel}
      </Button>}
    </form>
  );
}
