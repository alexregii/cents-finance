import {draftChanged} from "./draftChanged";
import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useState, type ChangeEvent, type Ref} from "react";
import {BadgeEuro, Pencil, RefreshCw} from "lucide-react";
import {usePrivateAmounts} from "./PlanningAmounts";
import {AnimatedNumber} from "../../ui/finance/AnimatedNumber";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {SectionHeader} from "../../shared/components/ui";
import {Button, IconButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {DecimalInput, FormField} from "../../ui/controls/FormField";
import type {PlanningPayload} from "../../shared/model/planning";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {planningApi as api} from "./api";

type Goal = PlanningPayload["goal"];
type GoalDraft = Parameters<typeof api.updateSavingsGoal>[0];

function focusRetry(form: HTMLFormElement | null) {
  if (!form || form.closest("[inert]")) return;
  if (document.activeElement !== document.body && !form.contains(document.activeElement)) return;
  form.querySelector<HTMLButtonElement>("[data-margin-retry]")?.focus({preventScroll: true});
}

export function PlanningSavingsGoal({goal, refreshMargin, setError, setStatus, feedbackRef}: {
  goal: Goal;
  refreshMargin: () => Promise<void>;
  setError: (message: string) => void;
  setStatus: (message: string) => void;
  feedbackRef?: Ref<HTMLDivElement>;
}) {
  const {t, locale} = useI18n();
  const privateAmounts = usePrivateAmounts();
  const [open, setOpen] = useState(false);
  const [edited, setDraft] = useState<{value: GoalDraft; saved?: true}>();
  const [pending, run] = useNamedAction<"save" | "retry" | null>(null);
  const initial = {percentage: String(goal.percentage), minimum: String(goal.minimum), active: goal.active};
  const draft = edited?.value ?? initial;
  const changed = !edited?.saved && draftChanged(draft, initial);
  const saving = pending === "save";
  const marginPending = Boolean(edited?.saved);
  const refreshingMargin = marginPending && pending !== null;
  const locked = saving || marginPending;

  const edit = (patch: Partial<GoalDraft>) => setDraft({value: {...draft, ...patch}});
  const numberField = (name: "percentage" | "minimum") => ({
    required: true, disabled: locked, value: draft[name],
    onChange: (event: ChangeEvent<HTMLInputElement>) => edit({[name]: event.target.value}),
  });

  const sync = (step: "save" | "retry") => run(step, async () => {
    setError("");
    if (step === "save") {
      setStatus("");
      try {
        await api.updateSavingsGoal(draft);
        setDraft({value: draft, saved: true});
      } catch (reason) {
        setError(errorMessage(reason, t("planning.goal.saveError")));
        return;
      }
    }
    try {
      await refreshMargin();
      setDraft(undefined);
      setStatus(t("planning.goal.savedUpdated"));
      setOpen(false);
    } catch {
      setStatus(t("planning.goal.savedPending"));
    }
  });

  return <section className="planning-savings-goal" data-unsaved-draft={changed ? "planning" : undefined}>
    <SectionHeader
      title={t("planning.goal.title")}
      detail={goal.active ? <>{t("planning.goal.active")}{!privateAmounts && <> · <AnimatedNumber value={goal.percentage} suffix={locale === "es" ? " %" : "%"} /></>}{t("planning.goal.min")}<MoneyAmount value={goal.minimum} tone="inherit" animated={false} /></> : goal.configured ? t("planning.goal.inactive") : t("planning.goal.unconfigured")}
      action={<IconButton aria-label={t("planning.goal.editAria")} title={t("planning.goal.editAria")} aria-haspopup="dialog" onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setOpen(true);
      }}><Pencil aria-hidden="true" /></IconButton>}
    />
    {open && <ActionSheet title={t("planning.goal.title")} closeLabel={t("planning.goal.close")} onClose={() => setOpen(false)}>
      <div className="planning-goal-editor" ref={feedbackRef}>
        <p className="planning-objective-note">{t(draft.active ? "planning.goal.noteActive" : "planning.goal.noteInactive")}</p>
        <form data-draft-managed="" ref={marginPending && !refreshingMargin ? focusRetry : undefined} className="entry-form" aria-busy={saving} onSubmit={(event) => {
          event.preventDefault();
          if (locked) return;
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
          void sync("save");
        }}>
          <FormField label={t("planning.goal.percentage")}><DecimalInput {...numberField("percentage")} range="percentage" /></FormField>
          <FormField label={t("planning.goal.monthlyMin")}><DecimalInput range="nonnegative" className="money-input" {...numberField("minimum")} /></FormField>
          <label className="check-row">
            <input type="checkbox" disabled={locked} checked={draft.active} onChange={(event) => edit({active: event.target.checked})} />
            {t("planning.goal.activeCheck")}
          </label>
          <div className="planning-goal-actions">
            <Button variant="primary" fullWidth type="submit" aria-disabled={locked || undefined} aria-busy={saving || undefined}>
              <BadgeEuro aria-hidden="true" />{saving ? t("planning.goal.saving") : t("planning.goal.save")}
            </Button>
            {changed && <Button variant="secondary" disabled={locked} onClick={() => setDraft(undefined)}>{t("common.reset")}</Button>}
            {marginPending && <Button data-margin-retry="true" variant="secondary"
              aria-disabled={refreshingMargin || undefined} aria-busy={refreshingMargin || undefined}
              onClick={(event) => {event.currentTarget.focus({preventScroll: true}); void sync("retry");}}>
              <RefreshCw aria-hidden="true" />{refreshingMargin ? t("planning.goal.updatingMargin") : t("planning.goal.retryMargin")}
            </Button>}
          </div>
        </form>
      </div>
    </ActionSheet>}
  </section>;
}
