import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {AmountFact, InlineAmount, usePrivateAmounts} from "./PlanningAmounts";
import {Plus} from "lucide-react";
import {useCallback, useLayoutEffect, useRef, useState, type Ref} from "react";
import {useRequestScope} from "../../shared/hooks/useLatestRead";
import {SectionHeader} from "../../shared/components/ui";
import {Button, TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ApiError} from "../../shared/api/client";
import {useI18n} from "../../shared/i18n/catalog";
import type {PlanningPayload} from "../../shared/model/planning";
import {planningApi as api, type ObjectiveDraft, type SavingsObjectiveMutation} from "./api";
import {PlanningAnnualReserveOptions} from "./PlanningAnnualReserveOptions";
import {usePlanningPage} from "./usePlanningPage";
import {usePlanRefresh} from "./useMonthlyPlan";
import {ObjectiveForm, objectiveDraft, objectiveError, SavingsObjectiveRow, type ObjectiveChange} from "./PlanningSavingsObjectiveRow";

type Props = {
  objectives: PlanningPayload["savings_objectives"];
  rules: PlanningPayload["rules"];
  routeKey?: string;
  clearCreateLink?: () => void;
  isActive?: boolean;
  refreshPlan: () => Promise<void>;
  setError: (message: string) => void;
  setStatus: (message: string) => void;
  feedbackRef?: Ref<HTMLDivElement>;
};

const newIdempotencyKey = () => {
  if (typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export function PlanningSavingsObjectives({objectives, rules, routeKey = "", isActive = true, clearCreateLink, refreshPlan, setError, setStatus, feedbackRef}: Props) {
  const {t} = useI18n();
  const privateAmounts = usePrivateAmounts();
  const [task, setTask] = useState<"create" | number | null>(null);
  const {visible, more, showMore, keep} = usePlanningPage(objectives.items, 4, (item) => `planning-objective-${item.id}`);
  const [draft, setDraft] = useState(objectiveDraft);
  const [pending, save] = useNamedAction<number | "goal" | null>(null);
  const saving = pending !== null;
  const {needsRefresh, refreshSaved} = usePlanRefresh(objectives, refreshPlan, setError,
    t("planning.obj.refreshError"));
  const keys = useRef(new Map<string, string>());
  const createButton = useRef<HTMLButtonElement>(null);
  const focus = useRequestScope();
  const [target, setTarget] = useState<{id: number; current: () => boolean} | null>(null);

  const creating = isActive && (routeKey || window.location.hash).endsWith("#planning-objective-create");
  const manage = useCallback((id: number | null) => {
    focus.invalidate();
    if (id !== null) keep(`planning-objective-${id}`);
    setTask(id);
    if (id === null && creating) clearCreateLink?.();
  }, [clearCreateLink, creating, focus, keep]);
  useLayoutEffect(() => {
    if (creating) {
      createButton.current?.focus();
      setTask("create");
    } else setTask(null);
    return focus.invalidate;
  }, [focus, isActive, routeKey, creating]);
  useLayoutEffect(() => {
    if (!target || saving) return;
    if (!target.current() || !isActive) return setTarget(null);
    const id = `planning-objective-${target.id}`;
    const trigger = document.getElementById(id);
    if (!trigger) return keep(id);
    focus.invalidate();
    setTarget(null);
    if (task === target.id) {
      document.querySelector<HTMLElement>(`[data-objective-id="${target.id}"] [data-initial-focus]`)?.focus();
    } else {
      trigger.focus();
      manage(target.id);
    }
  }, [focus, target, isActive, saving, task, visible, manage, keep]);

  const mutate = useCallback(async (
    action: () => Promise<SavingsObjectiveMutation>,
    message: (result: SavingsObjectiveMutation) => string,
    trigger?: HTMLButtonElement,
  ) => {
    const current = focus.begin();
    if (trigger && isActive) {
      document.addEventListener("focusin", (event) => {
        if (event.target !== trigger && event.target !== document.body) focus.invalidate();
      }, {capture: true, signal: focus.signal});
    }
    setError("");
    setStatus("");
    try {
      const result = await action();
      if (!await refreshSaved()) return;
      setStatus(message(result));
      if (trigger && isActive && current()) {
        // Closing the previous sheet restores its trigger before the result gets focus.
        setTarget({id: result.objective.id, current: focus.begin()});
      }
    } catch (reason) {
      if (current()) focus.invalidate();
      if (reason instanceof ApiError && ["stale_revision", "allocation_snapshot_changed"].includes(reason.code || "")) {
        // Keep the conflict visible even when the subsequent refresh fails.
        await refreshPlan().catch(() => undefined);
      }
      throw reason;
    }
  }, [focus, isActive, refreshPlan, refreshSaved, setError, setStatus]);

  const update = useCallback((id: number, input: ObjectiveChange, trigger?: HTMLButtonElement) =>
    "assigned_amount" in input
      ? mutate(() => api.updateSavingsObjectiveAllocation(id, input), () => t("planning.obj.allocationSaved"))
      : mutate(() => api.updateSavingsObjective(id, input), () => t("planning.obj.updated"), trigger), [mutate, t]);

  const create = (details: ObjectiveDraft | {recurring_rule_id: number}, trigger?: HTMLButtonElement) => {
    const rule = "recurring_rule_id" in details ? details.recurring_rule_id : null;
    return save(rule ?? "goal", async () => {
      const fingerprint = JSON.stringify(details);
      try {
        const key = keys.current.get(fingerprint) ?? newIdempotencyKey();
        keys.current.set(fingerprint, key);
        await mutate(
          () => api.createSavingsObjective({...details, idempotency_key: key}),
          ({created}) => rule !== null
            ? t(created ? "planning.obj.reserveCreated" : "planning.obj.alreadySavedPlan")
            : t(created ? "planning.obj.created" : "planning.obj.alreadySaved"),
          trigger,
        );
        keys.current.delete(fingerprint);
        if (rule === null) {
          setDraft(objectiveDraft());
          setTask((current) => current === "create" ? null : current);
        }
      } catch (reason) {
        setError(objectiveError(reason));
      }
    });
  };

  return <section className="planning-savings-objectives">
    <SectionHeader title={t("planning.obj.title")} action={needsRefresh ?
      <Button variant="primary" aria-busy={saving} onClick={() => void save("goal", refreshSaved)}>{t("planning.obj.refreshGoals")}</Button> :
      <Button ref={createButton} id="planning-objective-create" variant="primary" aria-haspopup="dialog" onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        setTask("create");
      }}><Plus aria-hidden="true" />{t("planning.obj.addGoal")}</Button>
    } />
    <div className="planning-objectives-content" inert={needsRefresh}>
      <dl className="planning-objective-summary" aria-label={t("planning.obj.summaryAria")}>
        <AmountFact label={t("planning.obj.ledgerBalance")} value={objectives.summary.ledger_balance} />
        <AmountFact label={t("planning.obj.assignedTotal")} value={objectives.summary.assigned_total} />
        <AmountFact label={t("planning.obj.freeToAssign")} value={objectives.summary.free_to_assign} />
      </dl>
      {objectives.summary.overallocated ? <div className="planning-objective-warning" role="alert">
        <strong>{t("planning.obj.overallocTitle")}<InlineAmount value={objectives.summary.overallocated_by} />.</strong>
        <span>{t("planning.obj.overallocBody")}</span>
      </div> : null}
      {objectives.items.length ? <ol className="planning-objective-list">
        {visible.map((objective) => <SavingsObjectiveRow
          key={objective.id}
          objective={objective}
          privateAmounts={privateAmounts}
          open={!needsRefresh && task === objective.id}
          onManage={manage}
          feedbackRef={feedbackRef}
          setError={setError}
          onUpdate={update}
        />)}
      </ol> : <p className="planning-objective-empty">{t("planning.obj.empty")}</p>}
      {more > 0 && <TextButton onClick={showMore}>{t("planning.reserve.seeMore", {count: more})}</TextButton>}
      {!needsRefresh && task === "create" && <ActionSheet title={t("planning.obj.addGoal")} className="planning-objective-create" closeLabel={t("planning.obj.closeCreate")}
        onClose={() => manage(null)}>
        <div ref={feedbackRef}>
          <ObjectiveForm draft={draft} onChange={setDraft} saving={saving} onSave={create} />
        </div>
      </ActionSheet>}
      <PlanningAnnualReserveOptions rules={rules} objectives={objectives.items} pending={pending} onPrepare={(id, trigger) => create({recurring_rule_id: id}, trigger)} />
    </div>
  </section>;
}
