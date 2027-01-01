import {useDesktop} from "../../shared/hooks/useDesktop";
import {useLayoutEffect, useMemo, useRef, useState} from "react";
import {ArrowLeft, Check, ChevronRight, Layers, List, Plus, Undo2} from "lucide-react";
import {formatDate} from "../../format";
import {movementIllustration} from "../../shared/adapters/movementIllustration";
import {ApiError} from "../../shared/api/client";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import {ruleSelectionNotice} from "../../shared/lib/reviewRuleHandoff";
import {Button, TextButton} from "../../ui/controls/Button";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import {MovementIllustration} from "../../ui/finance/MovementIllustration";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import type {PendingRuleRow} from "./api";
import {pendingRules} from "./reviewRuleModel";
import type {ReviewData} from "./useReviewData";
import {t, useI18n, type MessageKey} from "../../shared/i18n/catalog";

type Selection = {id: number; versions: Set<string>; notice: ReturnType<typeof ruleSelectionNotice>};
type RuleChange = {id: number; rows: PendingRuleRow[]; applicationId?: number};

function useRuleChange(review: ReviewData) {
  const [applied, setApplied] = useState<RuleChange & {total: number; applicationId: number}>();
  const [message, setMessage] = useState<MessageKey>();
  const [error, setError] = useState("");
  const [busy, execute, isPending] = useAsyncAction();
  const change = ({id, rows, applicationId}: RuleChange, onConflict?: () => void) => execute(async () => {
    const suggestion = rows[0].suggestion;
    setError("");
    try {
      const result = await review.changeRule(id, rows, applicationId);
      if (!result) {
        setError(t(suggestion ? "review.rulesStale" : "review.rulesOpBusy"));
      } else if ("partial" in result) {
        if (!applicationId || typeof result.partial !== "boolean") return setError(t("review.rulesChangeError"));
        setApplied(undefined);
        setMessage(!result.partial ? "review.rulesUndoAll" : suggestion ? "review.suggestion.partial" : "review.rulesUndoPartial");
      } else {
        const {application_id, total} = result.result;
        if (applicationId || !Number.isSafeInteger(application_id) || application_id < 1 || (suggestion && total !== 1)) {
          setError(t("review.rulesChangeError"));
          return;
        }
        setApplied({id, applicationId: application_id, total, rows});
        setMessage(total === 1 ? "review.rulesChangedOne" : "review.rulesChangedMany");
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        onConflict?.();
        if (suggestion) return setError(t("review.rulesStale"));
      }
      const fallback = t("review.rulesChangeError");
      setError(suggestion ? fallback : errorMessage(reason, fallback));
    }
  });
  const reset = () => {setMessage(undefined); setApplied(undefined); setError("");};
  return {applied, message, error, setError, busy, change, isPending, reset};
}

function RuleResult({action, review, onClose, onSettings}: {
  action: ReturnType<typeof useRuleChange>;
  review: ReviewData;
  onClose: () => void;
  onSettings?: (search: URLSearchParams) => void;
}) {
  const {t} = useI18n();
  const {message, busy, applied, change, error} = action;
  const heading = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    // On mount the sheet records the opener before moving focus to its initial target.
    const dialog = heading.current?.closest("dialog");
    if (!dialog?.open) return;
    heading.current?.focus({preventScroll: true});
    dialog.scrollTo?.(0, 0);
  }, [message, error]);
  return <>
    <p className="review-rule-receipt" ref={heading} data-initial-focus tabIndex={-1} role={error ? "alert" : "status"}>
      {!error && message && <Check aria-hidden="true" />}
      {error || t(message ?? "shared.applying", {count: applied?.total ?? 1})}
    </p>
    {review.error && <p role="alert">{review.error}</p>}
    {onSettings && <TextButton className="review-history-link" disabled={busy} onClick={() => {
      onClose();
      onSettings(new URLSearchParams("focus=rules&settings_section=rule-history"));
    }}>{t("review.suggestion.history")}</TextButton>}
    <div className="ui-sheet__actions">
      {applied && <Button variant="secondary" loading={busy} loadingLabel={t("review.undoing")}
        onClick={() => void change(applied)}><Undo2 aria-hidden="true" />{t("common.undo")}</Button>}
      <Button variant="primary" disabled={busy} onClick={onClose}>{t("dashboard.done")}</Button>
    </div>
  </>;
}

export function useSuggestionReceipt(review: ReviewData, onSettings: (search: URLSearchParams) => void,
  show: (sheet: "suggestion" | null) => void) {
  const {t} = useI18n();
  const action = useRuleChange(review);
  const accept = ({source, sourceId, ruleSuggestion}: PreparedReview) => {
    if (!ruleSuggestion || action.isPending()) return;
    const row = {source, id: sourceId, version: ruleSuggestion.review_version, suggestion: true} as const;
    action.reset();
    show("suggestion");
    void action.change({id: ruleSuggestion.id, rows: [row]});
  };
  const close = () => {
    if (action.isPending()) return;
    show(null);
    // A conflicting write may have removed the card that opened the sheet.
    requestAnimationFrame(() => {
      const workspace = document.getElementById("review-workspace");
      if (document.activeElement === document.body && !workspace?.closest("[inert]")) workspace?.focus({preventScroll: true});
    });
  };
  const receipt = <ActionSheet className="review-rules" title={t("review.rulesResult")} onClose={close}>
    <RuleResult action={action} review={review} onClose={close} onSettings={onSettings} />
  </ActionSheet>;
  return {accept, receipt};
}

function selectionFor({rule, candidates}: ReturnType<typeof pendingRules>[number], replacement?: number, linked = false): Selection {
  const notice = linked ? ruleSelectionNotice(rule) : "";
  const versions = new Set<string>();
  for (const {selected, prepared, version} of candidates) {
    if (!notice && selected && version && !(replacement && prepared.source === "csv")) versions.add(version);
  }
  return {id: rule.id, versions, notice};
}

export function ReviewRulesSheet({review, rows, requestedRule, scope, privateAmounts, disabled, stale, onClose, onGroups, groupsOpen, onSettings}: {
  review: ReviewData;
  rows: readonly PreparedReview[];
  requestedRule?: number;
  scope: string;
  privateAmounts: boolean;
  disabled: boolean;
  stale: boolean;
  onClose: () => void;
  onGroups?: () => void;
  groupsOpen: boolean;
  onSettings: (search: URLSearchParams) => void;
}) {
  const {t: tr} = useI18n();
  const desktop = useDesktop();
  const choices = useMemo(() => pendingRules(rows), [rows]);
  const [target, setTarget] = useState(requestedRule);
  const visible = target ? choices.filter(({rule}) => rule.id === target) : choices;
  const [selection, select] = useState<Selection | null>(null);
  const action = useRuleChange(review);
  const {message, error, setError, busy, isPending} = action;
  const choice = choices.find(({rule}) => rule.id === selection?.id);
  // Consume a link once. A refresh must never reselect a row the user unchecked.
  if (target && visible[0] && !disabled && !stale) {
    setTarget(undefined);
    select(selectionFor(visible[0], review.replacement, true));
  }
  const page = message ? "receipt" : selection ? "detail" : "index";
  const heading = useRef<HTMLParagraphElement>(null);
  const previous = useRef(page);
  useLayoutEffect(() => {
    if (previous.current === page) return;
    previous.current = page;
    heading.current?.focus({preventScroll: true});
    heading.current?.closest("dialog")?.scrollTo?.(0, 0);
  }, [page]);

  const selected: PendingRuleRow[] = [];
  for (const {prepared, version} of choice?.candidates ?? []) {
    if (version && selection?.versions.has(version)) selected.push({source: prepared.source, id: prepared.sourceId, version});
  }
  const changed = selection && (!choice || selected.length !== selection.versions.size);
  const back = () => {select(null); setError("");};
  const retry = () => {back(); review.reload();};
  const settings = (focus: string) => {onClose(); onSettings(new URLSearchParams({focus}));};
  function submit() {
    if (!choice || changed || !selected.length || disabled || stale) return;
    void action.change({id: choice.rule.id, rows: selected}, () => select(null));
  }

  return <ActionSheet inline={desktop && !selection && !message} className="review-rules" title={tr(message ? "review.rulesResult" : selection ? "review.rulesApply" : "review.rulesTitle")}
    onClose={() => {if (!isPending()) onClose();}}>
    {message ? <RuleResult action={action} review={review} onClose={onClose} /> : selection ? <>
      <TextButton disabled={busy} onClick={back}><ArrowLeft aria-hidden="true" />{tr("review.rules")}</TextButton>
      <p ref={heading} tabIndex={-1} className="review-rule-intro" data-initial-focus>
        {choice && <strong>{choice.rule.description} · {choice.rule.category.display_name}</strong>}
        {requestedRule && <span className="review-rule-scope">{scope}</span>}
        {tr("review.rulesIntro")}
      </p>
      {changed || stale ? <>
        <p role="alert">{tr("review.rulesStale")}</p>
        <Button variant="secondary" onClick={retry}>{tr("review.refreshReview")}</Button>
      </> : choice && <>
        {selection.notice && <p role="status">{tr(selection.notice)}</p>}
        {review.replacement && choice.candidates.some(({prepared}) => prepared.source === "csv") &&
          <p role="status">{tr("review.batchReplaced", {id: review.replacement})}</p>}
        <div className="review-rule-rows">
          {choice.candidates.map(({prepared: {item, source}, version, reason}) => (
            <label key={item.id}>
              <input type="checkbox" disabled={!version || busy} checked={Boolean(version && selection.versions.has(version))}
                onChange={(event) => {
                  if (!version) return;
                  const versions = new Set(selection.versions);
                  if (event.target.checked) versions.add(version);
                  else versions.delete(version);
                  select({...selection, versions});
                }} />
              <span>
                <strong>{item.description}</strong>
                <small>{tr(source === "csv" ? "review.csv" : "review.bank")} · {item.account?.name} · {formatDate(item.date)}</small>
                {reason && <small>{reason}</small>}
              </span>
              <MoneyAmount value={item.signedAmount} showPlus privateAmounts={privateAmounts} animated={false} />
            </label>
          ))}
        </div>
        {choice.candidates.some(({version}) => version) ? <div className="review-rule-submit">
          <Button variant="primary" fullWidth disabled={disabled || !selected.length}
            loading={busy} loadingLabel={tr("shared.applying")} onClick={submit}>
            {selected.length ? tr(selected.length === 1 ? "review.applyToPendingOne" : "review.applyToPendingMany", {count: selected.length}) : tr("review.selectOperations")}
          </Button>
        </div> : <Button variant="secondary" onClick={back}>{tr("review.backToRules")}</Button>}
      </>}
    </> : <>
      <p className="review-rule-intro" ref={heading} tabIndex={-1}>
        {scope}
        {disabled && !stale ? ` · ${tr("common.loading")}` : stale ? ` · ${tr("review.refreshToApply")}` : !choices.length && !disabled ? ` · ${tr("review.noRuleMatches")}` : ""}
      </p>
      {stale && <Button variant="secondary" onClick={retry}>{tr("review.refreshReview")}</Button>}
      {target && !disabled && !stale && !visible.length && choices.length > 0 &&
        <p>{tr("review.selectedRuleNoMatch")}</p>}
      {visible.length > 0 && <div aria-label={tr("review.matchesInView")} role="group" className="review-rule-choices">
        {visible.map(({rule, candidates}) => (
          <button type="button" key={rule.id} disabled={disabled || stale} onClick={() => {
            setError("");
            select(selectionFor({rule, candidates}, review.replacement));
          }}>
            <MovementIllustration kind={movementIllustration(rule.description, rule.category.display_name, rule.category.icon)} />
            <span><strong>{rule.description}</strong><small>{rule.category.display_name} · {tr(candidates.length === 1 ? "review.matchOne" : "review.matchMany", {count: candidates.length})}</small></span>
            <ChevronRight aria-hidden="true" />
          </button>
        ))}
      </div>}
      {target && choices.length > visible.length && <TextButton onClick={() => setTarget(undefined)}>{tr("review.viewAllMatches")}</TextButton>}
      <div className="ui-sheet__menu">
        <Button onClick={() => settings("new-rule")}><Plus aria-hidden="true" />{tr("settings.rules.titleNew")}</Button>
        <Button onClick={() => settings("rules")}><List aria-hidden="true" />{tr("palette.shortcutRules")}</Button>
        {onGroups && <Button onClick={onGroups}><Layers aria-hidden="true" />{tr(groupsOpen ? "review.hideGroups" : "review.groupsTitle")}</Button>}
      </div>
    </>}
    {!message && error && <p role="alert" className="message error">{error}</p>}
  </ActionSheet>;
}
