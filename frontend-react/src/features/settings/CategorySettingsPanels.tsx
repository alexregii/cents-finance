import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useLayoutEffect, useRef, useState, type ComponentProps} from "react";
import {AnimatePresence, motion, useIsPresent, useReducedMotion} from "motion/react";
import {movementIllustration} from "../../shared/adapters/movementIllustration";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {ArrowRight, Plus} from "lucide-react";
import {useI18n} from "../../shared/i18n/catalog";
import {settingsApi as api} from "./api";
import {ConfirmDialog} from "../../shared/components/ConfirmDialog";
import {Panel, SectionHeader} from "../../shared/components/ui";
import {Button} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {motionEase} from "../../shared/lib/motion";
import type {CategoryRule} from "./types";
import {rememberRuleForReview} from "../../shared/lib/reviewRuleHandoff";
import {AppliedRule, ApplyRuleDialog, useRuleApplications, type Preview} from "./RuleApplication";
import {CategoryRuleApplicationHistory} from "./CategoryRuleApplicationHistory";
import {CategoryRuleEditorPanel} from "./CategoryRuleEditorPanel";
import {applicationScope, matchModeLabel, ruleCountLabel, ruleImpact, ruleScope, type CategorySettingsPanelsProps} from "./CategorySettingsModel";
import {useRuleEditor} from "./useRuleEditor";
import {CategoryEditor, revealEditorForm as revealForm, useCategoryEditor} from "./CategoryEditor";

function RuleTransition(props: ComponentProps<typeof motion.div>) {
  const present = useIsPresent();
  return <motion.div {...props} aria-hidden={!present || undefined} inert={!present} />;
}

function RulePreviewSheet({preview, onReviewRule, onApply, onClose}: {
  preview: Preview;
  onReviewRule?: (rule: CategoryRule) => void;
  onApply: () => void;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const {rule, result} = preview;
  const examples = new Map<string, number>();
  for (const {description} of result.examples) examples.set(description, (examples.get(description) ?? 0) + 1);
  return <ActionSheet className="rule-scope-preview" title={t("settings.rules.previewTitle", {name: rule.description})} closeLabel={t("settings.rules.closePreview")} onClose={onClose}>
    <div className="rule-impact" tabIndex={-1} data-initial-focus>
      <strong>{ruleImpact(result)}</strong>
      <span>{t("settings.rules.destCategory", {name: rule.category.display_name})}</span>
    </div>
    <div className="rule-impact">
      <strong>{t("settings.rules.historyAndPending")}</strong>
      <span>{result.total ? applicationScope(result) : t("settings.rules.noMatches")}</span>
      {result.already_categorized > 0 && <span>
        {t(result.already_categorized === 1 ? "settings.rules.alreadyOne" : "settings.rules.alreadyMany", {count: result.already_categorized})}
      </span>}
    </div>
    {examples.size > 0 && <div>
      <h3>{t("settings.rules.examples")}</h3>
      <ul aria-label={t("settings.rules.examples")} className="rule-scope-examples">
        {[...examples].map(([description, count]) => <li key={description}>
          <span>{description}</span>
          {count > 1 && <span><span className="sr-only">{t("settings.rules.repsSr")}</span>×{count}</span>}
        </li>)}
      </ul>
    </div>}
    <div className="rule-preview-actions">
      {onReviewRule && rule.active && <Button variant="secondary" onClick={() => {
        onClose();
        onReviewRule(rule);
      }}>{t("settings.rules.onlyReviewPending")}</Button>}
      <Button variant="primary" aria-haspopup="dialog" disabled={!result.changes} onClick={onApply}>{t("settings.rules.applyChanges")}</Button>
    </div>
  </ActionSheet>;
}

export function CategorySettingsPanels(props: CategorySettingsPanelsProps) {
  const categoryEditor = useCategoryEditor(props);
  return <RuleSettingsPanels {...props} categoryEditor={categoryEditor} />;
}

export function RuleSettingsPanels(props: CategorySettingsPanelsProps & {categoryEditor?: ReturnType<typeof useCategoryEditor>}) {
  const {t} = useI18n();
  const {categories, rules, load, setStatus, accounts = [], categoryEditor, showRules = true,
    showCategoryList = true, openRuleList = false} = props;
  const editor = useRuleEditor(props);
  const [rulePendingDeletion, setRulePendingDeletion] = useState<CategoryRule | null>(null);
  const [tested, setPreview] = useState<Preview | null>(null);
  const [testing, test] = useNamedAction<number | null>(null);
  const actions = useRuleApplications(rules, load, setStatus);
  const preview = actions.current(tested);
  const ruleListPanelRef = useRef<HTMLDivElement>(null);
  const wasEditing = useRef(editor.open);
  useLayoutEffect(() => {
    if (wasEditing.current && !editor.open && document.activeElement === document.body && props.visible !== false) {
      ruleListPanelRef.current?.querySelector<HTMLButtonElement>("[data-new-rule]")?.focus({preventScroll: true});
    }
    wasEditing.current = editor.open;
  }, [editor.open, props.visible]);
  const reduceMotion = useReducedMotion();
  const resultTransition = reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase};
  const focusRuleTrigger = (ruleId: number) => {
    const trigger = ruleListPanelRef.current?.querySelector<HTMLButtonElement>(`button[data-rule-preview-id="${ruleId}"]`);
    if (!trigger) return;
    trigger.focus({preventScroll: true});
    const {top, bottom} = trigger.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) revealForm(trigger);
  };
  const previewRule = (rule: CategoryRule, trigger: HTMLButtonElement) => test(rule.id, async () => {
    trigger.focus({preventScroll: true});
    setPreview(null);
    const next = await actions.preview(rule);
    if (trigger === document.activeElement) setPreview(next);
  });

  useLayoutEffect(() => {
    if (!openRuleList || editor.open || props.visible === false) return;
    const target = ruleListPanelRef.current;
    target?.focus({preventScroll: true});
    revealForm(target);
  }, [openRuleList, props.visible]);

  const listCategories = categoryEditor && showCategoryList;
  const title = t(listCategories ? showRules ? "settings.rules.catsAndRules" : "settings.rules.catsOnly" : "settings.rules.rulesOnly");
  const detail = [
    listCategories && `${categories.length} ${t(categories.length === 1 ? "settings.cat.categoryOne" : "settings.cat.categoryMany")}`,
    showRules && (listCategories || rules.length > 1) && ruleCountLabel(rules.length),
  ].filter(Boolean).join(" · ");
  const saved = rules.find((item) => item.id === editor.lastSavedId);
  const review = props.onReviewRule && ((rule: CategoryRule) => {
    const {id, description, kind, category, priority, match_mode, account, amount_min, amount_max} = rule;
    rememberRuleForReview({id, description, kind, category, priority, match_mode, account_id: account?.id ?? null, amount_min, amount_max});
    props.onReviewRule?.(id);
  });

  return (
    <>
      {categoryEditor && <CategoryEditor {...categoryEditor} />}
      {showRules && editor.open && props.visible !== false && <CategoryRuleEditorPanel categories={categories} accounts={accounts} editor={editor} />}

      {saved?.active && review && !editor.saving && <div className="rule-saved">
        <strong>{saved.description} → {saved.category.display_name}</strong>
        <Button variant="secondary" onClick={() => review(saved)}>{t("settings.rules.applyToPending")} <ArrowRight aria-hidden="true" /></Button>
      </div>}

      <div ref={ruleListPanelRef} tabIndex={-1} role="region" aria-label={title} className={categoryEditor ? "dual-grid" : "automation-rule-list"}>
        {(showCategoryList || showRules) ? <Panel>
          <SectionHeader
            title={title}
            detail={detail ? detail + "." : undefined}
            action={<div className="inline-actions">
              {categoryEditor && <Button variant="secondary" aria-haspopup="dialog" aria-disabled={categoryEditor.saving || undefined} onClick={(event) => {
                event.currentTarget.focus({preventScroll: true});
                categoryEditor.edit();
              }}><Plus aria-hidden="true" />{t("settings.cat.newCategory")}</Button>}
              {showRules && <Button data-new-rule variant="secondary" aria-haspopup="dialog" aria-disabled={editor.saving || undefined} onClick={(event) => {
                event.currentTarget.focus({preventScroll: true});
                editor.toggle();
              }}><Plus aria-hidden="true" />{t("settings.rules.titleNew")}</Button>}
            </div>}
          />
          {listCategories && (categories.length ? (
            <div className="stack-list compact-stack">
              {categories.slice().sort((a, b) => a.display_name.localeCompare(b.display_name)).map((category) => (
                <div className="list-card" key={`category-${category.id}`}>
                  <strong>{category.display_name}</strong>
                  <span>{t(category.kind === "expense" ? "settings.cat.expense" : "settings.cat.income")}{category.exclude_from_analytics ? t("settings.rules.excludedAnalytics") : ""}</span>
                  <div className="inline-actions">
                    <Button variant="secondary" onClick={(event) => {
                      event.currentTarget.focus({preventScroll: true});
                      categoryEditor.edit(category);
                    }}>{t("common.edit")}</Button>
                  </div>
                </div>
              ))}
            </div>
          ) : <div className="empty-state empty-state--plain">{t("settings.rules.noCatsYet")}</div>)}
          {showRules && (rules.length ? (
            <div className="rule-catalog">
              {rules.map((rule) => (
                <motion.div layout="position" transition={resultTransition} initial={editor.lastSavedId === rule.id && !reduceMotion ? {height: 0, opacity: 0} : false} animate={{height: "auto", opacity: 1}} className={`list-card rule-catalog-item ${editor.lastSavedId === rule.id ? "category-rule-entry-motion" : ""}`} key={rule.id}>
                  <div className="rule-identity">
                    <MovementIllustration kind={movementIllustration(rule.description, rule.category.display_name, rule.category.icon)} />
                    <div>
                      <strong id={`settings-rule-${rule.id}`}>{rule.description} → {rule.category.display_name}</strong>
                      <small>{t(rule.kind === "expense" ? "settings.cat.expense" : "settings.cat.income")} · {matchModeLabel(rule.match_mode)} · {ruleScope(rule, props.privateAmounts)}</small>
                    </div>
                  </div>
                  <div className="inline-actions" role="group" aria-labelledby={`settings-rule-${rule.id}`}>
                    <Button variant="secondary" aria-haspopup="dialog" aria-disabled={editor.saving || undefined} onClick={(event) => {
                      if (editor.saving) return;
                      event.currentTarget.focus({preventScroll: true});
                      editor.edit(rule);
                    }}>{t("common.edit")}</Button>
                    <Button aria-haspopup="dialog" data-rule-preview-id={rule.id} variant="secondary" aria-disabled={testing !== null || undefined}
                      aria-busy={testing === rule.id || undefined} onClick={(event) => void previewRule(rule, event.currentTarget)}>
                      {t(testing === rule.id ? "settings.rules.testing" : "settings.rules.test")}
                    </Button>
                    <Button variant="secondary" onClick={(event) => {event.currentTarget.focus({preventScroll: true}); setRulePendingDeletion(rule);}}>{t("common.delete")}</Button>
                  </div>
                </motion.div>
              ))}
            </div>
          ) : <div className="empty-state empty-state--plain top-gap">{t("settings.rules.emptyRules")}</div>)}
        </Panel> : null}

      </div>
      {preview && !actions.approval && props.visible !== false && <RulePreviewSheet preview={preview}
        onReviewRule={review} onApply={() => actions.confirm(preview)} onClose={() => setPreview(null)} />}
      <AnimatePresence initial={false} mode="wait">
        {!preview && actions.recent && <RuleTransition
          key="rule-application" className="top-gap category-rule-result-motion"
          initial={reduceMotion ? false : {height: 0, opacity: 0}} animate={{height: "auto", opacity: 1}}
          exit={{height: 0, opacity: 0}} transition={resultTransition}
        >
          <AppliedRule actions={actions} restoreFocus={focusRuleTrigger} />
        </RuleTransition>}
      </AnimatePresence>
      {rulePendingDeletion ? (
        <ConfirmDialog
          title={t("settings.rules.deleteTitle", {name: rulePendingDeletion.description})}
          description={t("settings.rules.deleteDesc")}
          confirmLabel={t("settings.rules.deleteConfirm")}
          onCancel={() => setRulePendingDeletion(null)}
          onConfirm={async () => {
            await api.deleteCategoryRule(rulePendingDeletion.id);
            setStatus(t("settings.rules.deleted"));
            await load({deleted: rulePendingDeletion.id}).catch(() => setStatus(t("settings.rules.deletedRefreshErr")));
          }}
        />
      ) : null}
      <ApplyRuleDialog actions={actions} onApplied={() => setPreview(null)} />
      {props.showHistory && <CategoryRuleApplicationHistory actions={actions} />}
    </>
  );
}
