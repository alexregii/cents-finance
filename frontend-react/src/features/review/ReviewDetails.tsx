import {useId} from "react";
import {formatDate} from "../../format";
import {FormField, Input, Select} from "../../ui/controls/FormField";
import {useI18n} from "../../shared/i18n/catalog";
import type {PreparedReview, ReviewDraft} from "./adapters/reviewAdapterTypes";
import type {ReviewEditorOptions} from "./adapters/reviewEditorAdapter";

export function ReviewDetails({prepared, disabled, refundCandidates, edit}: {
  prepared: PreparedReview;
  disabled: boolean;
  refundCandidates: ReviewEditorOptions["refundCandidates"];
  edit: (patch: Partial<ReviewDraft>) => void;
}) {
  const {t} = useI18n();
  const scopeId = useId();
  const {capabilities, suggestion, draft} = prepared;
  if (!prepared.preservedRefundDescription && !prepared.preservedAllocationLabels?.length && !suggestion?.reason
    && !capabilities.canChooseRefund && !capabilities.canRememberCategory && !capabilities.canPersistStandaloneEdit) return null;
  return <div className="prepared-review-details">
    {prepared.preservedRefundDescription ? <p className="prepared-review-suggestion">
      <strong>{t("review.linkedRefund")}</strong> {t("review.associatedExpense", {desc: prepared.preservedRefundDescription})}
    </p> : null}
    {prepared.preservedAllocationLabels?.length ? <p className="prepared-review-suggestion">
      <strong>{t("review.existingSplit")}</strong> {t("review.existingSplitDesc", {labels: prepared.preservedAllocationLabels.join(", ")})}
    </p> : null}
    {capabilities.canChooseRefund ? <FormField label={t("review.refundOf")} className="compact-label">
      <Select disabled={disabled} value={draft.refund_for} onChange={(event) => edit({refund_for: event.target.value})}>
        <option value="">{t("review.notARefund")}</option>
        {draft.refund_for && !refundCandidates.some(({id}) => String(id) === draft.refund_for) &&
          <option value={draft.refund_for}>{prepared.preservedRefundDescription ?? t("review.linkedExpenseNum", {id: draft.refund_for})}</option>}
        {refundCandidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{formatDate(candidate.date)} · {candidate.description}</option>)}
      </Select>
    </FormField> : null}
    {capabilities.canRememberCategory ? <div className="review-global-rule">
      <label className="check-row compact-check-row">
        <input type="checkbox" disabled={disabled} aria-describedby={scopeId} checked={draft.remember_category} onChange={(event) => edit({remember_category: event.target.checked})} />
        {t("review.rememberCategory")}
      </label>
      <small id={scopeId}>{t("review.rememberScope")}</small>
    </div> : null}
    {capabilities.canPersistStandaloneEdit ? <div className="entry-form compact-entry-form review-new-category">
      <FormField label={t("review.newCategory")}>
        <Input type="text" value={draft.new_category} onChange={(event) => edit({new_category: event.target.value})} placeholder={t("review.newCategoryPlaceholder")} disabled={disabled} />
      </FormField>
      <FormField label={t("review.subcategory")}>
        <Input type="text" value={draft.new_subcategory} onChange={(event) => edit({new_subcategory: event.target.value})} placeholder={t("common.optional")} disabled={disabled} />
      </FormField>
    </div> : null}
    {suggestion?.reason && <p className="prepared-review-suggestion">
      <strong>{t("review.suggestion")}</strong>
      {suggestion.modelName ? ` · ${suggestion.modelName}` : ""}
      {suggestion.confidence != null ? ` · ${t("review.confidence", {pct: Math.round(suggestion.confidence * 100)})}` : ""}
      {suggestion.status ? ` · ${suggestion.status}` : ""} · {suggestion.reason}
    </p>}
  </div>;
}
