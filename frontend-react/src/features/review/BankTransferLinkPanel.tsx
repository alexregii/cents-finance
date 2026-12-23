import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useCallback, useEffect, useState} from "react";
import {displayEuro, formatDate} from "../../format";
import {Button} from "../../ui/controls/Button";
import {FormField, Select} from "../../ui/controls/FormField";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import type {BankTransferLinkPayload} from "./adapters/reviewAdapterTypes";
import {reviewApi} from "./api";
import type {BankReviewRow, BankTransferCandidate} from "./types";
import {t, useI18n} from "../../shared/i18n/catalog";

type Props = {
  origin: BankReviewRow;
  isActive: boolean;
  disabled?: boolean;
  privateAmounts: boolean;
  onConfirm: (input: BankTransferLinkPayload) => Promise<boolean>;
  onCancel: () => void;
};

export function UnlinkedTransferRows({rows, activeId, privateAmounts, onLink}: {rows: readonly BankReviewRow[]; activeId: number | null; privateAmounts: boolean; onLink: (id: number) => void}) {
  const {t: tr} = useI18n();
  if (!rows.length) return null;
  return <section className="bank-transfer-unlinked" aria-label={tr("review.unlinkedTransfers")}>
    <h3>{tr("review.unlinkedTransfers")}</h3>
    <div className="bank-transfer-unlinked__list">
      {rows.map((row) => <div className="bank-transfer-unlinked__row" key={row.id}>
        <div className="bank-transfer-unlinked__copy">
          <strong>{row.description}</strong>
          <span>{row.bank_account.account.name} · {formatDate(row.booking_date)} · <MoneyAmount value={row.amount} privateAmounts={privateAmounts} animated={false} tone="inherit" /></span>
        </div>
        {row.review?.can_link_transfer === false ? <span>{tr("review.linkUnavailable")}</span> : <Button id={`bank-transfer-open-${row.id}`} data-bank-transfer-open variant="secondary" aria-expanded={activeId === row.id} aria-controls={activeId === row.id ? `bank-transfer-link-panel-${row.id}` : undefined} onClick={() => onLink(row.id)}>{tr("review.reviewTransfer")}</Button>}
      </div>)}
    </div>
  </section>;
}

const candidateKey = (candidate: BankTransferCandidate) => `${candidate.candidate_type}:${candidate.candidate_id}`;

export function BankTransferLinkPanel({origin, isActive, privateAmounts, disabled = false, onConfirm, onCancel}: Props) {
  const {t: tr} = useI18n();
  const [options, setOptions] = useState<BankTransferCandidate[] | null>(null);
  const candidates = options ?? [];
  const [selectedKey, setSelectedKey] = useState("");
  const [confirmFee, setConfirmFee] = useState(false);
  const {loading, read, cancel: cancelRead, snapshot, error, setError} = useLatestRead(t("review.searchCounterpartsError"), true);
  const [busy, execute] = useAsyncAction();
  const search = useCallback(() => read(
    (signal) => reviewApi.bankTransferOptions(origin.id, {signal}),
    ({candidates: next}) => {
      setOptions(next);
      setSelectedKey(next.length === 1 ? candidateKey(next[0]) : "");
      setConfirmFee(false);
    },
  ), [origin.id, read]);

  useEffect(() => {
    if (options) return;
    if (isActive) void search();
    else cancelRead();
  }, [isActive, options, search, cancelRead]);
  useEffect(() => {
    if (privateAmounts) setConfirmFee(false);
  }, [privateAmounts]);

  const selected = candidates.find((candidate) => candidateKey(candidate) === selectedKey);
  const [beforeFee, afterFee] = tr("review.confirmFee").split("{amount}");
  const feePending = selected?.requires_fee_confirmation && (privateAmounts || !confirmFee);
  const transferDescription = (candidate: BankTransferCandidate) => tr(candidate.candidate_type === "bank_row"
    ? "review.linkTwoRows"
    : "review.linkExistingPair");
  const cancel = () => {
    cancelRead();
    onCancel();
  };

  function confirm() {
    if (!selected || busy || disabled) return;
    if (feePending) {
      setError(tr(privateAmounts ? "review.feeShowAmounts" : "review.feeConfirmOrCancel"));
      return;
    }
    return execute(async () => {
      const current = snapshot();
      setError("");
      try {
        const completed = await onConfirm({
          candidate_type: selected.candidate_type,
          candidate_id: selected.candidate_id,
          confirm_fee: confirmFee,
        });
        if (!current()) return;
        if (completed) cancel();
        else setError(t("review.linkFailedCheck"));
      } catch (reason) {
        if (current()) setError(reason instanceof Error ? reason.message : t("review.linkFailed"));
      }
    });
  }

  return <section id={`bank-transfer-link-panel-${origin.id}`} className="bank-transfer-link-panel" role="region" aria-label={tr("review.transferPreviewLabel")}>
    <h3>{tr("review.linkTransferTitle")}</h3>
    <p className="bank-transfer-link-panel__origin">{origin.bank_account.account.name} · {formatDate(origin.booking_date)} · {origin.description} · <MoneyAmount value={origin.amount} privateAmounts={privateAmounts} animated={false} tone="inherit" /></p>
    {loading ? <span role="status">{tr("review.searchingCounterparts")}</span> : null}
    {!loading && !error && !candidates.length ? <p>{tr("review.noCounterpart")}</p> : null}
    {!loading && candidates.length ? <FormField label={tr("review.counterpart")} className="compact-label">
      <Select value={selectedKey} onChange={(event) => {setSelectedKey(event.target.value); setConfirmFee(false);}}>
        <option value="">{tr("review.selectCounterpart")}</option>
        {candidates.map((candidate) => <option key={candidateKey(candidate)} value={candidateKey(candidate)}>
          {tr(candidate.source === "existing_pair" ? "review.existingPair" : "review.bankEntry")} · {formatDate(candidate.outgoing.booking_date)} → {formatDate(candidate.incoming.booking_date)} · {candidate.outgoing.account.name} → {candidate.incoming.account.name} · {displayEuro(candidate.transfer_amount, privateAmounts)}
        </option>)}
      </Select>
    </FormField> : null}
    {selected ? <div className="bank-transfer-link-panel__preview" aria-live="polite">
      <p><strong>{tr("review.leavesFrom", {name: selected.outgoing.account.name})}</strong> {formatDate(selected.outgoing.booking_date)} · {selected.outgoing.description} · <MoneyAmount value={selected.outgoing.amount} privateAmounts={privateAmounts} animated={false} tone="inherit" /></p>
      <p><strong>{tr("review.entersInto", {name: selected.incoming.account.name})}</strong> {formatDate(selected.incoming.booking_date)} · {selected.incoming.description} · <MoneyAmount value={selected.incoming.amount} privateAmounts={privateAmounts} animated={false} tone="inherit" /></p>
      <p>{transferDescription(selected)}</p>
      {selected.requires_fee_confirmation && privateAmounts ? <p>{tr("review.feeShowAmounts")}</p> : null}
      {selected.requires_fee_confirmation && !privateAmounts ? <label className="check-row">
        <input type="checkbox" checked={confirmFee} onChange={(event) => setConfirmFee(event.target.checked)} />
        {beforeFee}<MoneyAmount value={selected.fee_amount} privateAmounts={privateAmounts} animated={false} tone="inherit" />{afterFee}
      </label> : null}
    </div> : null}
    {error ? <p role="alert" className="bank-transfer-link-panel__error">{error}</p> : null}
    <div className="inline-actions">
      {error && !loading && !candidates.length ? <Button variant="secondary" onClick={search}>{tr("review.retrySearch")}</Button> : null}
      <Button variant="secondary" onClick={cancel}>{tr("common.cancel")}</Button>
      {selected ? <Button
        variant="primary"
        aria-disabled={disabled || busy || feePending || undefined}
        aria-busy={busy || undefined}
        onClick={confirm}
      >{tr(busy ? "review.linking" : selected.requires_fee_confirmation ? "review.confirmTransferFee" : "review.confirmTransfer")}</Button> : null}
    </div>
  </section>;
}
