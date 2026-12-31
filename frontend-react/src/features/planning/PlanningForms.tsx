import {draftChanged} from "./draftChanged";
import {useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent} from "react";
import {Loader2, Repeat2, Save, WalletCards, X} from "lucide-react";
import {ApiError} from "../../shared/api/client";
import {FieldError} from "../../shared/components/FieldError";
import {ErrorBanner, StatusBanner} from "../../shared/components/ui";
import type {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import type {Budget, PlanningPayload, RecurringRule} from "../../shared/model/planning";
import {DecimalInput, FormField, Input, Select, Textarea} from "../../ui/controls/FormField";
import {Button, IconButton} from "../../ui/controls/Button";
import {isComposing} from "../../ui/foundations/isComposing";
import {planningApi as api} from "./api";
import type {ComposerKind} from "./focusPlanningResult";
import type {PreparedBudgetTarget} from "./usePlanRoute";

export type ComposerRequest =
  | {kind: "budget"; month: string; edit?: Budget}
  | {kind: "recurring"; edit?: RecurringRule; date?: string};

type Props = {
  actions: ReturnType<typeof useNamedAction<string>>;
  planning: PlanningPayload;
  selectedMonth: string;
  preparedBudget?: PreparedBudgetTarget | null;
  request: ComposerRequest | null;
  onClose: (kind: ComposerKind) => void;
  onSaved: (kind: ComposerKind, id: number, message: string) => Promise<void>;
};

type BudgetFields = {month: string; category: string; limit: string};
type BudgetEditor = {
  openedMonth?: string;
  edit?: Budget;
  draft?: BudgetFields;
  initial?: BudgetFields;
  notice?: {key?: string; message: string};
};

function ruleEditor(today: string, edit?: RecurringRule) {
  const draft = {
    name: edit?.name ?? "", kind: String(edit?.kind ?? "expense"), amount: String(edit?.amount ?? ""),
    account: String(edit?.account.id ?? ""), category: String(edit?.category.id ?? ""),
    frequency: edit?.frequency ?? "monthly", day_of_month: String(edit?.day_of_month ?? Number(today.slice(-2))),
    start_date: edit?.start_date ?? today, end_date: edit?.end_date ?? "",
    notes: edit?.notes ?? "",
  };
  return {edit, draft, initial: draft};
}

type Feedback = Record<ComposerKind, {fields: Record<string, string[]>; message?: string; keptDate?: boolean}>;
type FieldChange = ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>;

function focusField(kind: ComposerKind, name = kind === "budget" ? "month" : "name", center = false) {
  const ref = (form: HTMLFormElement | null) => {
    if (!form || form.closest("[inert]")) return;
    const field = form.elements.namedItem(name);
    if (!(field instanceof HTMLElement)) return;
    field.focus({preventScroll: center});
    // Native focus can leave a linked budget behind the mobile navigation bar.
    if (center) field.scrollIntoView?.({block: "center", behavior: "instant"});
  };
  return {kind, ref};
}

export function PlanningForms({planning, selectedMonth, preparedBudget, request, actions: [saving, submit], onClose, onSaved}: Props) {
  const {t} = useI18n();
  const [budget, setBudget] = useState<BudgetEditor>({});
  const [ruleDraft, setRule] = useState<ReturnType<typeof ruleEditor>>();
  const rule = ruleDraft ?? ruleEditor(planning.period.as_of);
  const [feedback, setFeedback] = useState<Feedback>({budget: {fields: {}}, recurring: {fields: {}}});
  const clearFeedback = (kind: ComposerKind) => setFeedback((current) => ({...current, [kind]: {fields: {}}}));
  const [intent, setIntent] = useState<{request: Props["request"]; focus?: ReturnType<typeof focusField>}>({request: null});
  const anchor = useRef<{panel: HTMLElement; top: number} | null>(null);
  const returnTo = useRef<ComposerKind | null>(null);
  const active = intent.focus?.kind;
  // An untouched form keeps its opening month until closed. A draft survives closing.
  const budgetForm = budget.draft ?? {month: budget.openedMonth ?? selectedMonth, category: "", limit: ""};

  // Resolve the explicit edit before applying any suggestion arriving in the same render.
  if (intent.request !== request) {
    setIntent({request, focus: request ? focusField(request.kind) : undefined});
    if (request?.kind === "budget") {
      const {month, edit} = request;
      if (edit && edit.id !== budget.edit?.id) {
        clearFeedback("budget");
        const draft = {month: edit.month, category: String(edit.category.id), limit: String(edit.limit)};
        setBudget({...budget, openedMonth: month, edit, draft, initial: draft});
      } else if (!budget.openedMonth) setBudget({...budget, openedMonth: month});
    } else if (request?.edit && request.edit.id !== rule.edit?.id) {
      clearFeedback("recurring");
      setRule(ruleEditor(planning.period.as_of, request.edit));
    } else if (request?.kind === "recurring" && request.date && !saving) {
      if (rule.edit || draftChanged(rule.draft, rule.initial)) {
        setFeedback({...feedback, recurring: {...feedback.recurring, keptDate: true}});
      } else {
        clearFeedback("recurring");
        setRule(ruleEditor(request.date));
      }
    }
  } else if (budget.edit && budget.edit.month === planning.period.month && saving !== "budget"
    && !planning.budgets.some(({id}) => id === budget.edit?.id)) {
    clearFeedback("budget");
    setBudget({...budget, edit: undefined, notice: {key: preparedBudget?.key,
      message: t("planning.forms.budgetMissing")}});
  } else if (!preparedBudget && budget.notice?.key) {
    setBudget({...budget, notice: undefined});
  } else if (preparedBudget && preparedBudget.key !== budget.notice?.key) {
    const {key, month, categoryId, categoryName, existingBudget} = preparedBudget;
    const keep = budget.draft;
    const message = keep ? t("planning.forms.draftKept")
      : existingBudget ? t("planning.forms.budgetExists", {name: categoryName})
      : t("planning.forms.budgetPrepared", {name: categoryName});
    const draft = keep ?? {month, category: String(categoryId), limit: String(existingBudget?.limit ?? "")};
    setBudget({
      openedMonth: month, notice: {key, message},
      edit: keep ? budget.edit : existingBudget ?? undefined,
      draft, initial: keep ? budget.initial : draft,
    });
    setIntent({request, focus: focusField("budget", "limit", true)});
  }

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    if (saved.panel.isConnected && !saved.panel.closest("[inert]")) {
      const delta = saved.panel.getBoundingClientRect().top - saved.top;
      if (Math.abs(delta) > 0.5) window.scrollTo({top: Math.max(0, window.scrollY + delta), behavior: "instant"});
    }
    if (!saving) anchor.current = null;
  }, [planning, saving, feedback, active]);

  useLayoutEffect(() => {
    if (active || !returnTo.current) return;
    const trigger = document.getElementById(`planning-new-${returnTo.current}`);
    returnTo.current = null;
    if (trigger?.closest("[inert]")) return;
    if (trigger?.closest('[data-section="closed"]')) {
      document.querySelector<HTMLElement>(".planning-calendar-day[tabindex='0']")?.focus();
    } else trigger?.focus();
  }, [active]);

  const close = (kind: ComposerKind, keepDraft = false) => {
    // Consume a suggestion until navigation removes its key from the URL.
    if (kind === "budget") setBudget((current) => ({
      ...(keepDraft && {draft: current.draft, initial: current.initial, edit: current.edit}),
      notice: current.notice && {...current.notice, message: ""},
    }));
    else if (!keepDraft) setRule(undefined);
    if (!keepDraft) clearFeedback(kind);
    setIntent((current) => current.focus?.kind === kind ? {request: current.request} : current);
    onClose(kind);
  };

  const leave = (kind: ComposerKind, keepDraft: boolean) => {
    if (saving) return;
    returnTo.current = kind;
    close(kind, keepDraft);
  };
  const open = (kind: ComposerKind) => {
    if (kind === "budget") setBudget({...budget, openedMonth: budget.openedMonth ?? selectedMonth});
    setIntent({request, focus: focusField(kind)});
  };

  const reject = (kind: ComposerKind, fields: Feedback[ComposerKind]["fields"], message?: string) => {
    setFeedback((current) => ({...current, [kind]: {fields, message}}));
    const [name] = Object.keys(fields);
    if (name) setIntent((current) => current.focus?.kind === kind ? {...current, focus: focusField(kind, name)} : current);
  };

  const save = (kind: ComposerKind) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const {start_date, end_date} = rule.draft;
    if (kind === "recurring" && end_date && end_date < start_date) {
      reject(kind, {end_date: [t("planning.forms.endBeforeStart")]});
      return;
    }
    return submit(kind, async () => {
      const panel = event.currentTarget.closest<HTMLElement>(".planning-composers");
      if (panel) anchor.current = {panel, top: panel.getBoundingClientRect().top};
      clearFeedback(kind);
      try {
        if (kind === "budget") {
          const result = budget.edit ? await api.updateBudget(budget.edit.id, budgetForm) : await api.createBudget(budgetForm);
          await onSaved(kind, result.budget.id, t(budget.edit ? "planning.forms.budgetUpdated" : "planning.forms.budgetSaved"));
        } else {
          const result = rule.edit ? await api.updateRecurringRule(rule.edit.id, rule.draft)
            : await api.createRecurringRule({...rule.draft, active: true});
          await onSaved(kind, result.rule.id, t(rule.edit ? "planning.forms.recurringUpdated" : "planning.forms.recurringSaved"));
        }
        close(kind);
      } catch (error) {
        reject(kind, error instanceof ApiError ? error.errors ?? {} : {},
          errorMessage(error, t("planning.forms.saveError")));
      }
    });
  };

  const formProps = (kind: ComposerKind) => ({
    className: "entry-form", "data-draft-managed": "", "aria-busy": saving === kind, onSubmit: save(kind),
    ref: intent.focus?.kind === kind ? intent.focus.ref : undefined,
  });

  const errorId = (kind: ComposerKind, name: string) => kind === "budget" ? `budget-${name}-error` : `rule-${name.split("_")[0]}-error`;
  const error = (kind: ComposerKind, name: string) => feedback[kind].fields[name] &&
    <FieldError errors={feedback[kind].fields} name={name} id={errorId(kind, name)} />;
  const field = (kind: ComposerKind, name: string, value: string) => ({
    name, value, disabled: saving === kind,
    "aria-invalid": Boolean(feedback[kind].fields[name]),
    "aria-describedby": feedback[kind].fields[name] ? errorId(kind, name) : undefined,
    onChange: ({currentTarget}: FieldChange) => {
      const next = currentTarget.value;
      if (kind === "budget") {
        setBudget((current) => ({...current, initial: current.initial ?? budgetForm, draft: {...(current.draft ?? budgetForm), [name]: next}}));
      } else {
        const patch = name === "kind" ? {kind: next, category: ""} : {[name]: next};
        setRule({...rule, draft: {...rule.draft, ...patch}});
      }
    },
  });
  const budgetField = (name: keyof typeof budgetForm) => field("budget", name, budgetForm[name]);
  const ruleField = (name: keyof typeof rule.draft) => field("recurring", name, rule.draft[name]);
  const categories = (kind: string) => planning.categories.filter((item) => item.active && item.kind === kind)
    .map((item) => <option key={item.id} value={item.id}>{item.display_name}</option>);
  // The catalog contains active choices only. Existing rules may keep their
  // inactive references, while a budget requires an active expense category.
  const savedAccount = rule.edit?.account;
  const savedCategory = rule.edit?.category;

  const changed = {
    budget: draftChanged(budget.draft, budget.initial ?? budgetForm),
    recurring: draftChanged(rule.draft, rule.initial),
  };
  const actions = (kind: ComposerKind) => {
    const editing = kind === "budget" ? budget.edit : rule.edit;
    const Icon = kind === "budget" ? Save : Repeat2;
    return <>
      {(editing || changed[kind]) && <Button variant="secondary" fullWidth disabled={Boolean(saving)} onClick={() => leave(kind, false)}>
        {t(editing ? "planning.forms.cancelEdit" : "common.cancel")}
      </Button>}
      <Button variant="primary" fullWidth type="submit" aria-disabled={Boolean(saving) || undefined} aria-busy={saving === kind || undefined}>
        {saving === kind ? <Loader2 className="spin" aria-hidden="true" /> : <Icon aria-hidden="true" />}
        {saving === kind ? t("planning.sub.saving") : t(kind === "budget" ? "planning.forms.saveBudget" : "planning.forms.saveRecurring")}
      </Button>
    </>;
  };

  const title = {
    budget: t(budget.edit ? "planning.forms.editBudget" : "planning.forms.newBudget"),
    recurring: t(rule.edit ? "planning.forms.editRecurring" : "planning.forms.newRecurring"),
  };
  return (
    <section className="planning-composers" data-unsaved-draft={changed.budget || changed.recurring ? "planning" : undefined}
      aria-label={t("planning.forms.sectionAria")} onKeyDown={(event) => {
      if (active && event.key === "Escape" && !event.defaultPrevented && !isComposing(event.nativeEvent)) leave(active, true);
    }}>
      <div className="planning-composer-actions">
        {active && <h3>{title[active]}</h3>}
        {active !== "budget" && <Button id="planning-new-budget" variant="secondary" disabled={Boolean(saving)} onClick={() => open("budget")}>
          <WalletCards aria-hidden="true" />{title.budget}
        </Button>}
        {active !== "recurring" && <Button id="planning-new-recurring" variant="secondary" disabled={Boolean(saving)} onClick={() => open("recurring")}>
          <Repeat2 aria-hidden="true" />{title.recurring}
        </Button>}
        {active && <IconButton aria-label={t(active === "budget" ? "planning.forms.closeBudget" : "planning.forms.closeRecurring")} disabled={Boolean(saving)}
          onClick={() => leave(active, true)}><X aria-hidden="true" /></IconButton>}
      </div>
      {active === "recurring" && feedback.recurring.keptDate && <StatusBanner message={t("planning.cal.draftKept")} />}
      {active && feedback[active].message && <ErrorBanner message={feedback[active].message} />}
      {active === "budget" && <>
        {budget.notice?.message && <StatusBanner message={budget.notice.message} />}
        <form {...formProps("budget")}>
          <FormField label={t("planning.forms.month")} error={error("budget", "month")}>
            <Input {...budgetField("month")} type="month" required />
          </FormField>
          <FormField label={t("planning.forms.limit")} error={error("budget", "limit")}>
            <DecimalInput className="money-input" {...budgetField("limit")} range="positive" required />
          </FormField>
          <FormField label={t("planning.forms.category")} fullWidth error={error("budget", "category")}>
            <Select {...budgetField("category")} required>
              <option value="">{budget.edit?.category.active === false
                ? t("planning.forms.inactiveChooseOther", {name: budget.edit.category.display_name})
                : t("planning.forms.selectCategory")}</option>
              {categories("expense")}
            </Select>
          </FormField>
          {actions("budget")}
        </form>
      </>}
      {active === "recurring" &&
        <form {...formProps("recurring")}>
          <FormField label={t("planning.forms.name")} fullWidth error={error("recurring", "name")}><Input {...ruleField("name")} type="text" required maxLength={120} /></FormField>
          <FormField label={t("planning.forms.type")} error={error("recurring", "kind")}><Select {...ruleField("kind")} required><option value="expense">{t("planning.forms.expense")}</option><option value="income">{t("planning.forms.income")}</option></Select></FormField>
          <FormField label={t("planning.forms.amount")} error={error("recurring", "amount")}><DecimalInput className="money-input" {...ruleField("amount")} range="positive" required /></FormField>
          <FormField label={t("planning.forms.account")} error={error("recurring", "account")}>
            <Select {...ruleField("account")} required>
              <option value="">{t("planning.forms.selectAccount")}</option>
              {savedAccount?.active === false && rule.draft.account === String(savedAccount.id) &&
                <option value={savedAccount.id}>{savedAccount.name}{t("planning.forms.inactiveSuffix")}</option>}
              {planning.accounts.filter((account) => account.active).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </Select>
          </FormField>
          <FormField label={t("planning.forms.category")} error={error("recurring", "category")}>
            <Select {...ruleField("category")} required>
              <option value="">{t("planning.forms.selectCategory")}</option>
              {savedCategory?.active === false && rule.draft.category === String(savedCategory.id) &&
                <option value={savedCategory.id}>{savedCategory.display_name}{t("planning.forms.inactiveSuffix")}</option>}
              {categories(rule.draft.kind)}
            </Select>
          </FormField>
          <FormField label={t("planning.forms.frequency")} error={error("recurring", "frequency")}><Select {...ruleField("frequency")} required><option value="monthly">{t("planning.forms.monthly")}</option><option value="yearly">{t("planning.forms.yearly")}</option></Select></FormField>
          <FormField label={t("planning.forms.day")} error={error("recurring", "day_of_month")}><Input {...ruleField("day_of_month")} type="number" inputMode="numeric" min="1" max="31" required /></FormField>
          <FormField label={t("planning.forms.start")} error={error("recurring", "start_date")}><Input {...ruleField("start_date")} type="date" required /></FormField>
          <FormField label={t("planning.forms.end")} hint={t("planning.forms.optional")} error={error("recurring", "end_date")}><Input {...ruleField("end_date")} type="date" min={rule.draft.start_date} /></FormField>
          <FormField label={t("planning.forms.notes")} hint={t("planning.forms.optional")} fullWidth error={error("recurring", "notes")}><Textarea {...ruleField("notes")} rows={2} /></FormField>
          {actions("recurring")}
        </form>
      }
    </section>
  );
}
