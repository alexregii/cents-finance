import {ApiError} from "../../shared/api/client";
import {t, useI18n} from "../../shared/i18n/catalog";
import {useState} from "react";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {Panel, SectionHeader} from "../../shared/components/ui";
import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {Button} from "../../ui/controls/Button";
import {settingsApi as api} from "./api";
import {applicationScope} from "./CategorySettingsModel";
import type {CategoryRule, CategoryRuleApplyResult, CategoryRulePreview} from "./types";

export type Preview = {rule: CategoryRule; result: CategoryRulePreview};
type Applied = {ruleId: number; result: CategoryRuleApplyResult};
type Actions = ReturnType<typeof useRuleApplications>;

export function useRuleApplications(rules: CategoryRule[], load: () => Promise<void>, setStatus: (value: string) => void) {
  const [pending, confirm] = useState<Preview | null>(null);
  const [recent, setRecent] = useState<Applied | null>(null);
  const [undone, setUndone] = useState<Partial<Record<number, "partial" | "undone">>>({});
  const [undoing, run] = useNamedAction<number | null>(null);

  // A preview describes one server snapshot. Reusing the id after an edit is insufficient.
  const current = (preview: Preview | null) => preview && rules.includes(preview.rule) ? preview : null;
  const approval = current(pending);
  const preview = async (rule: CategoryRule) => {
    try {
      return {rule, result: (await api.previewCategoryRule(rule.id, rule.category.id)).result};
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setStatus(reason.message);
        await load().catch(() => setStatus(t("settings.rules.reloadBeforeTest")));
      } else setStatus(t("settings.rules.errTest"));
      return null;
    }
  };

  const apply = async (afterApply: (ruleId: number) => void) => {
    if (!approval) return;
    const ruleId = approval.rule.id;
    let result: CategoryRuleApplyResult;
    try {
      ({result} = await api.applyCategoryRule(ruleId, approval.result.impact_version));
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.status !== 409) throw reason;
      confirm(null);
      afterApply(ruleId);
      setStatus(reason.message);
      await load().catch(() => setStatus(t("settings.rules.reloadBeforeTest")));
      return;
    }
    confirm(null);
    afterApply(ruleId);
    setRecent({ruleId, result});
    setStatus(t("settings.rules.appliedCount", {count: result.total, word: t(result.total === 1 ? "settings.rules.recordOne" : "settings.rules.recordMany")}));
    await load().catch(() => setStatus(t("settings.rules.appliedRefreshErr")));
  };

  // The result and the history row can both refer to the same application.
  const undo = (ruleId: number, id: number) => run(id, async () => {
    if (undone[id]) return;
    const {partial} = await api.undoCategoryRule(ruleId, id);
    setUndone((current) => ({...current, [id]: partial ? "partial" : "undone"}));
    setStatus(t(partial ? "settings.rules.undonePartial" : "settings.rules.undone"));
    await load().catch(() => setStatus(t("settings.rules.undoneRefreshErr")));
    return true;
  });
  const undoRecent = async (restoreFocus?: (id: number) => void) => {
    if (!recent) return;
    try {
      if (!await undo(recent.ruleId, recent.result.application_id)) return;
    } catch {
      setStatus(t("settings.rules.errUndo"));
      return;
    }
    restoreFocus?.(recent.ruleId);
  };

  return {current, preview, approval, confirm, apply, undo, undoRecent, undoing, undone,
    recent: recent && !undone[recent.result.application_id] ? recent : null};
}

export function ApplyRuleDialog({actions, onApplied}: {actions: Actions; onApplied: (ruleId: number) => void}) {
  const {t} = useI18n();
  if (!actions.approval) return null;
  const {rule, result} = actions.approval;
  return <ConfirmDialog
    title={t("settings.rules.applyHistoryTitle", {name: rule.description})}
    description={t("settings.rules.applyHistoryDesc", {category: rule.category.display_name, count: result.changes, word: t(result.changes === 1 ? "settings.rules.recordOne" : "settings.rules.recordMany")})}
    confirmLabel={t("settings.rules.applyChanges")}
    onCancel={() => actions.confirm(null)}
    onConfirm={() => actions.apply(onApplied)}
  />;
}

export function AppliedRule({actions, compact, restoreFocus}: {actions: Actions; compact?: boolean; restoreFocus?: (id: number) => void}) {
  const {t} = useI18n();
  if (!actions.recent) return null;
  const {result} = actions.recent;
  const busy = actions.undoing === result.application_id;
  const detail = t("settings.rules.appliedDetail", {scope: applicationScope(result)});
  const controls = <div className="inline-actions">
    <Button variant="secondary" aria-disabled={actions.undoing !== null || undefined} aria-busy={busy || undefined}
      onClick={(event) => {
        event.currentTarget.focus({preventScroll: true});
        void actions.undoRecent(restoreFocus);
      }}>
      {t(busy ? "settings.merge.undoing" : "settings.rules.undoApply")}
    </Button>
  </div>;
  return compact
    ? <div className="inline-confirm"><strong>{t("settings.rules.appliedTitle")}</strong><span>{detail}</span>{controls}</div>
    : <Panel><SectionHeader title={t("settings.rules.appliedTitle")} detail={detail} />{controls}</Panel>;
}
