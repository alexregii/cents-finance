import {draftChanged} from "./draftChanged";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {AmountFact, InlineAmount} from "./PlanningAmounts";
import {Pencil} from "lucide-react";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {memo, useLayoutEffect, useRef, useState, type ChangeEvent, type Ref} from "react";
import {formatDate} from "../../format";
import {ApiError} from "../../shared/api/client";
import {t, useI18n} from "../../shared/i18n/catalog";
import type {SavingsObjective, SavingsObjectiveSummary} from "../../shared/model/planning";
import {Button} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {annualReserveDescription} from "./PlanningAnnualReserveOptions";
import {DecimalInput, FormField, Input, Select} from "../../ui/controls/FormField";
import type {ObjectiveDraft, SavingsObjectiveAllocation, SavingsObjectiveUpdate} from "./api";

export type ObjectiveChange = SavingsObjectiveAllocation | SavingsObjectiveUpdate;

type RowDraft = {
  source: SavingsObjective;
  assigned?: string;
  archiving?: boolean;
  details?: ObjectiveDraft;
  confirmation?: {input: ObjectiveChange; summary: SavingsObjectiveSummary};
};

type RowProps = {
  objective: SavingsObjective;
  privateAmounts: boolean;
  open: boolean;
  onManage: (id: number | null) => void;
  feedbackRef?: Ref<HTMLDivElement>;
  setError: (message: string) => void;
  onUpdate: (id: number, input: ObjectiveChange, trigger?: HTMLButtonElement) => Promise<void>;
};

const priorityKeys = {1: "planning.obj.priority1", 2: "planning.obj.priority2", 3: "planning.obj.priority3"} as const;

export function objectiveDraft(objective?: SavingsObjective): ObjectiveDraft {
  return {
    name: objective?.name ?? "",
    target_amount: objective?.target_amount.toFixed(2) ?? "",
    target_date: objective?.target_date ?? "",
    priority: objective?.priority ?? 2,
  };
}

export function ObjectiveForm({draft, onChange, onSave, onCancel, saving, linked, id}: {
  draft: ObjectiveDraft;
  onChange: (draft: ObjectiveDraft) => void;
  onSave: (draft: ObjectiveDraft, trigger?: HTMLButtonElement) => void;
  onCancel?: () => void;
  saving: boolean;
  linked?: boolean;
  id?: string;
}) {
  const {t} = useI18n();
  const field = (name: Exclude<keyof ObjectiveDraft, "priority">) => ({
    name, value: draft[name], disabled: saving, required: true,
    onChange: (event: ChangeEvent<HTMLInputElement>) => onChange({...draft, [name]: event.target.value}),
  });
  return <form data-draft-managed="" id={id} className="entry-form planning-objective-form" aria-busy={saving} onSubmit={(event) => {
    event.preventDefault();
    const trigger = (event.nativeEvent as SubmitEvent).submitter;
    onSave({...draft, name: draft.name.trim()}, trigger instanceof HTMLButtonElement ? trigger : undefined);
  }}>
    <FormField label={t("planning.obj.purpose")}><Input {...field("name")} maxLength={100} /></FormField>
    {linked ? <p className="planning-objective-note">{t("planning.obj.linkedNote")}</p> : <>
      <FormField label={t("planning.obj.targetAmount")}>
        <DecimalInput className="money-input" {...field("target_amount")} range="positive" />
      </FormField>
      <FormField label={t("planning.obj.targetDate")}>
        <Input {...field("target_date")} type="date" />
      </FormField>
    </>}
    <FormField label={t("planning.obj.priority")}>
      <Select name="priority" value={draft.priority} disabled={saving} onChange={(event) => onChange({...draft, priority: Number(event.target.value) as ObjectiveDraft["priority"]})}>
        {([1, 2, 3] as const).map((level) => <option key={level} value={level}>{t(priorityKeys[level])}</option>)}
      </Select>
    </FormField>
    <div className="planning-objective-form-actions">
      <Button variant="primary" type="submit" aria-disabled={saving || undefined} aria-busy={saving || undefined}>
        {id ? t(saving ? "planning.sub.saving" : "planning.obj.saveDetails") : t(saving ? "planning.obj.savingGoal" : "planning.obj.createGoal")}
      </Button>
      {onCancel && <Button variant="secondary" disabled={saving} onClick={onCancel}>{t("planning.forms.cancelEdit")}</Button>}
    </div>
  </form>;
}

export function objectiveError(reason: unknown) {
  return reason instanceof Error ? reason.message : t("planning.obj.saveError");
}

function confirmationSummary(reason: ApiError): SavingsObjectiveSummary | null {
  if (!reason.payload || typeof reason.payload !== "object") return null;
  const summary = (reason.payload as {summary?: unknown}).summary;
  if (!summary || typeof summary !== "object") return null;
  const candidate = summary as Partial<SavingsObjectiveSummary>;
  return typeof candidate.confirmation_token === "string"
    && typeof candidate.assigned_total === "number"
    && typeof candidate.eligible_balance === "number"
    && typeof candidate.overallocated_by === "number"
    && typeof candidate.overallocated === "boolean"
    ? candidate as SavingsObjectiveSummary
    : null;
}

export const SavingsObjectiveRow = memo(function SavingsObjectiveRow({objective, privateAmounts, open, onManage, feedbackRef, setError, onUpdate}: RowProps) {
  const {t} = useI18n();
  const [draft, setDraft] = useState<RowDraft>({source: objective});
  const {source, assigned = objective.assigned_amount.toFixed(2), archiving, details, confirmation} = draft;
  const [saving, save] = useAsyncAction();
  const edit = (patch: Partial<RowDraft>) => setDraft((current) => ({...current, ...patch}));

  const editButton = useRef<HTMLButtonElement>(null);
  const editing = Boolean(details);
  const editFormId = `planning-objective-edit-${objective.id}`;
  useLayoutEffect(() => {
    if (!open) return;
    if (editing) document.getElementById(editFormId)?.querySelector("input")?.focus();
    else if (document.activeElement === document.body) editButton.current?.focus();
  }, [open, editing, editFormId]);

  // A refresh may replace either half of the row while the other is being edited.
  if (source !== objective) {
    const sameAmount = source.assigned_amount === objective.assigned_amount;
    const sameDetails = source.name === objective.name && source.priority === objective.priority
      && source.target_amount === objective.target_amount && source.target_date === objective.target_date;
    const current = sameAmount && sameDetails && source.revision === objective.revision;
    setDraft({
      source: objective, archiving: current && archiving,
      assigned: sameAmount ? draft.assigned : undefined,
      details: sameDetails ? details : undefined,
      confirmation: current ? confirmation : undefined,
    });
  }

  const run = (input: ObjectiveChange, trigger?: HTMLButtonElement) => save(async () => {
    try {
      await onUpdate(objective.id, input, trigger);
      edit({
        confirmation: undefined,
        archiving: false,
        ...("assigned_amount" in input && {assigned: undefined}),
        ...("name" in input && {details: undefined}),
      });
    } catch (reason) {
      if (("assigned_amount" in input || input.archived === false) && reason instanceof ApiError
          && ["over_allocation_confirmation_required", "allocation_snapshot_changed"].includes(reason.code || "")) {
        const summary = confirmationSummary(reason);
        if (summary?.overallocated) {
          setDraft((current) => current.source.revision === input.expected_revision ? {...current, confirmation: {input, summary}} : current);
          return;
        }
        edit({confirmation: undefined});
      }
      setError(objectiveError(reason));
    }
  });

  const expected_revision = objective.revision;
  const busy = {"aria-disabled": saving || undefined, "aria-busy": saving || undefined};
  const saveDetails = (details: ObjectiveDraft) => {
    const fields = objective.recurring_rule_id ? {name: details.name, priority: details.priority} : details;
    return run({...fields, expected_revision});
  };

  const status = t(objective.archived ? "planning.obj.archived" : objective.achieved ? "planning.obj.achieved" : "planning.obj.inProgress");
  const id = `planning-objective-${objective.id}`;

  const allocationChanged = assigned !== objective.assigned_amount.toFixed(2);
  const changed = !objective.archived && (allocationChanged || (details && draftChanged(details, objectiveDraft(objective))));
  return <li className="planning-objective-row" data-objective-id={objective.id} data-unsaved-draft={changed ? "planning" : undefined}>
    <h3 className="planning-objective-heading" aria-labelledby={`${id}-name`}>
      <Button id={id} variant="secondary" className="planning-objective-manage" aria-label={t("planning.obj.manageAria", {name: objective.name})}
        aria-haspopup="dialog" aria-describedby={`${id}-target`}
        onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          onManage(objective.id);
        }}>
        <MovementIllustration kind="goal" />
        <span className="planning-objective-caption">
          <span className="planning-objective-name">
            <span id={`${id}-name`}>{objective.name}</span>
            {(objective.archived || objective.achieved) && <small>{status}</small>}
          </span>
          <span className="money" id={`${id}-target`}>
            <span className="sr-only">{t("planning.obj.srStatusTarget", {status})} </span>
            <MoneyAmount value={objective.target_amount} tone="inherit" animated={false} />
          </span>
        </span>
        <Pencil aria-hidden="true" />
      </Button>
    </h3>
    {open && <ActionSheet title={t("planning.obj.manageAria", {name: objective.name})} closeLabel={t("planning.obj.close")} className="planning-objective-sheet"
      onClose={() => onManage(null)}>
      <div ref={feedbackRef} className="planning-objective-details">
        {details && !objective.archived ? <ObjectiveForm id={editFormId} draft={details} onChange={(details) => edit({details})}
          saving={saving} linked={Boolean(objective.recurring_rule_id)} onSave={saveDetails}
          onCancel={() => edit({details: undefined})} /> : <dl className="planning-objective-facts">
          <AmountFact label={t("planning.obj.target")} value={objective.target_amount} />
          <AmountFact label={t("planning.obj.assigned")} value={objective.assigned_amount} />
          <AmountFact label={t("planning.obj.remaining")} value={objective.remaining_amount} />
          <div><dt>{t("planning.obj.targetDate")}</dt><dd>{formatDate(objective.target_date)}</dd></div>
          <div><dt>{t("planning.obj.priority")}</dt><dd>{t(priorityKeys[objective.priority])}</dd></div>
          <div><dt>{t("planning.obj.status")}</dt><dd>{status}</dd></div>
        </dl>}
        {objective.annual_reserve ? <p className="planning-objective-note" data-annual-reserve-status={objective.annual_reserve.status}>{annualReserveDescription(objective.annual_reserve, privateAmounts)}</p> : null}

        {objective.archived ? <div className="planning-objective-actions">
          <p>{t("planning.obj.archivedNote")}</p>
          <Button data-initial-focus variant="secondary" {...busy} onClick={() => void run({expected_revision, archived: false})}>{t("planning.obj.reactivate")}</Button>
        </div> : <>
          <form data-draft-managed="" className="entry-form planning-objective-allocation" aria-busy={saving} onSubmit={(event) => {event.preventDefault(); void run({expected_revision, assigned_amount: assigned});}}>
            <FormField label={t("planning.obj.assignedAmount")}><DecimalInput data-initial-focus className="money-input" range="nonnegative" required value={assigned} disabled={saving} onChange={(event) => edit({assigned: event.target.value, confirmation: undefined})} /></FormField>
            {allocationChanged && <Button variant="secondary" disabled={saving}
              onClick={() => edit({assigned: undefined, confirmation: undefined})}>{t("common.reset")}</Button>}
            <Button variant="primary" type="submit" {...busy}>{t(saving ? "planning.sub.saving" : "planning.obj.saveAllocation")}</Button>
          </form>
          <div className="planning-objective-actions">
            {!details && <Button ref={editButton} variant="secondary" onClick={() => edit({details: objectiveDraft(objective)})}>{t("planning.obj.editDetails")}</Button>}
            {objective.recurring_rule_id ? <Button variant="secondary" {...busy} onClick={() => void run({expected_revision, recurring_rule_id: null})}>{t("planning.obj.unlinkAnnual")}</Button> : null}
            {!archiving ? <Button variant="secondary" aria-disabled={saving || undefined} onClick={() => {if (!saving) edit({archiving: true});}}>{t("planning.obj.archive")}</Button> : <div className="planning-objective-archive-confirm" role="group" aria-label={t("planning.obj.confirmArchiveAria", {name: objective.name})}>
              <p>{t("planning.obj.archiveNoteBefore")}<InlineAmount value={objective.assigned_amount} />{t("planning.obj.archiveNoteAfter")}</p>
              <Button variant="danger" {...busy} onClick={({currentTarget}) => void run({expected_revision, archived: true}, document.activeElement === currentTarget ? currentTarget : undefined)}>{t(saving ? "planning.obj.archiving" : "planning.obj.confirmArchive")}</Button>
              <Button variant="secondary" onClick={() => edit({archiving: false})}>{t("common.cancel")}</Button>
            </div>}
          </div>
        </>}

        {confirmation ? <div className="planning-objective-confirmation" role="alert">
          <p>{t("planning.obj.overallocBefore")}<InlineAmount value={confirmation.summary.assigned_total} />{t("planning.obj.overallocMid")}<InlineAmount value={confirmation.summary.eligible_balance} />{t("planning.obj.overallocOver")}<InlineAmount value={confirmation.summary.overallocated_by} />{t("planning.obj.overallocAfter")}</p>
          <Button variant="primary" {...busy} onClick={() => void run({
            ...confirmation.input, confirm_overallocation: true, confirmed_snapshot: confirmation.summary.confirmation_token,
          })}>{t("assigned_amount" in confirmation.input ? "planning.obj.confirmAllocation" : "planning.obj.reactivateAnyway")}</Button>
          <Button variant="secondary" onClick={() => edit({confirmation: undefined})}>{t("common.cancel")}</Button>
        </div> : null}
      </div>
    </ActionSheet>}
  </li>;
});
