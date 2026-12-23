import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useEffect, useState} from "react";
import {Button, TextButton} from "../../ui/controls/Button";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ReviewRuleReceipt} from "../../ui/finance/ReviewRuleReceipt";
import type {PreparedReview} from "./adapters/reviewAdapterTypes";
import type {ReviewRuleConflict, ReviewRuleGroup} from "./reviewRuleModel";
import {t, useI18n} from "../../shared/i18n/catalog";

export function ReviewRuleGroups({groups, conflicts, privateAmounts = false, active = true, disabled = false, focusTargetId, onApply}: {
  groups: readonly ReviewRuleGroup[];
  conflicts: readonly ReviewRuleConflict[];
  privateAmounts?: boolean;
  active?: boolean;
  disabled?: boolean;
  focusTargetId: string;
  onApply: (group: ReviewRuleGroup, rows: readonly PreparedReview[]) => Promise<boolean>;
}) {
  const {t: tr} = useI18n();
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [receiptPrivacy, setReceiptPrivacy] = useState(false);
  const [busy, execute, isPending] = useAsyncAction();
  const [error, setError] = useState("");
  const group = active ? groups.find(({id}) => id === openGroupId) : undefined;
  const included = group?.rows.filter(({sourceId}) => !excluded.includes(String(sourceId))) ?? [];

  useEffect(() => {
    if (!openGroupId || group) return;
    setOpenGroupId(null);
    if (active) document.getElementById(focusTargetId)?.focus({preventScroll: true});
  }, [active, focusTargetId, group, openGroupId]);

  const applyGroup = () => execute(async () => {
    if (disabled || !group || !included.length) return;
    setError("");
    try {
      if (await onApply(group, included)) {
        setOpenGroupId(null);
        requestAnimationFrame(() => {
          const workspace = document.getElementById(focusTargetId);
          if (!workspace?.closest("[inert]")) workspace?.focus({preventScroll: true});
        });
      } else {
        setError(t("review.groupApplyPartial"));
      }
    } catch {
      setError(t("review.groupApplyError"));
    }
  });

  if (!groups.length && !conflicts.length) return null;

  return <section className="review-rule-groups" aria-labelledby={`${focusTargetId}-groups-title`}>
    <h3 id={`${focusTargetId}-groups-title`}>{tr("review.groupsTitle")}</h3>
    <ul className="review-rule-groups__list">
      {groups.map((candidate) => {
        const account = candidate.rows[0]?.item.account?.name;
        const count = candidate.rows.length;
        const summary = `${tr("review.groupSummary", {count, category: candidate.rule.category.display_name})}${account ? ` · ${account}` : ""}`;
        return <li className="review-rule-groups__item" key={candidate.id}>
          <div className="review-rule-groups__summary">
            <strong>{candidate.rule.description}</strong>
            <small>{summary}</small>
          </div>
          <Button variant="secondary" aria-haspopup="dialog" aria-label={tr("review.viewDetailAria", {rule: candidate.rule.description, summary})} disabled={disabled || busy} onClick={() => {
            setExcluded([]);
            setReceiptPrivacy(false);
            setError("");
            setOpenGroupId(candidate.id);
          }}>{tr("stats.viewDetail")}</Button>
        </li>;
      })}
    </ul>
    {active && conflicts.length > 0 && <RuleConflicts conflicts={conflicts} />}
    {group && <ReviewRuleReceipt
      rule={group.rule.description}
      category={{name: group.rule.category.display_name, color: group.rule.category.color}}
      account={group.rows[0]?.item.account ?? null}
      rows={group.rows.map(({sourceId, item}) => ({
        id: String(sourceId),
        description: item.description,
        date: item.date,
        signedAmount: item.signedAmount,
        included: !excluded.includes(String(sourceId)),
      }))}
      total={included.reduce((cents, {item}) => cents + Math.round(item.signedAmount * 100), 0) / 100}
      privateAmounts={privateAmounts || receiptPrivacy}
      busy={busy || disabled}
      error={error}
      onTogglePrivateAmounts={privateAmounts ? undefined : () => setReceiptPrivacy((masked) => !masked)}
      onInclude={(id, selected) => setExcluded((current) => selected ? current.filter((value) => value !== id) : [...current, id])}
      onConfirm={() => {void applyGroup();}}
      onDismiss={() => {if (!isPending()) setOpenGroupId(null);}}
    />}
  </section>;
}

function RuleConflicts({conflicts}: {conflicts: readonly ReviewRuleConflict[]}) {
  const {t} = useI18n();
  const [open, setOpen] = useState(false);
  return <>
    <TextButton aria-haspopup="dialog" onClick={(event) => {
      event.currentTarget.focus({preventScroll: true});
      setOpen(true);
    }}>{t(conflicts.length === 1 ? "review.reviewSeparateOne" : "review.reviewSeparateMany", {count: conflicts.length})}</TextButton>
    {open && <ActionSheet title={t("review.individualReview")} className="review-rule-groups__conflicts" onClose={() => setOpen(false)}>
      <p>{t("review.conflictsDesc")}</p>
      <ul>{conflicts.map(({prepared, matches, reason}) => <li key={`${prepared.source}-${prepared.sourceId}`}>
        <strong>#{prepared.sourceId} · {prepared.item.description}</strong>
        <span>{reason}</span>
        {matches.length > 1 ? <small>{matches.map((rule) => t("review.ruleArrow", {id: rule.id, category: rule.category.display_name})).join(" · ")}</small> : null}
      </li>)}</ul>
    </ActionSheet>}
  </>;
}
