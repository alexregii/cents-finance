import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {LoadingPanel} from "../../shared/components/ui";
import {ApiError} from "../../shared/api/client";
import {importsApi, previewImport} from "../../shared/api/imports";
import {errorMessage} from "../../shared/lib/errors";
import type {CsvImportPreview} from "../../shared/model/imports";
import {Button, TextButton} from "../../ui/controls/Button";
import {FilePicker, FormField, Select} from "../../ui/controls/FormField";
import {CsvPreview, hasCsvSample} from "./CsvPreview";
import type {useCsvQueue} from "./CsvReviewControls";
import {getCatalog, t, useI18n, type MessageKey} from "../../shared/i18n/catalog";
import {getLocale} from "../../shared/i18n/locale";

export type CsvReviewProps = {
  queue: ReturnType<typeof useCsvQueue>;
  navigateToSettings: (search: URLSearchParams) => void;
  open: boolean;
  onClose: () => void;
  onReview: () => void;
};

function reveal(element: HTMLElement | null) {
  if (!element?.isConnected || element.closest("[inert]")) return;
  element.focus({preventScroll: true});
  const {top, bottom} = element.getBoundingClientRect();
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (top < 0 || bottom > window.innerHeight) element.scrollIntoView({block: "nearest", behavior: reduced ? "auto" : "smooth"});
}

function csvError(reason: unknown, preview = false) {
  const payload = reason instanceof ApiError ? reason.payload as {csv_issue?: {reason: string; row?: number | null}} : null;
  const issue = payload?.csv_issue;
  const key = `review.eu.problem.${issue?.reason}` as MessageKey;
  if (issue && Object.prototype.hasOwnProperty.call(getCatalog(getLocale()), key)) {
    const row = issue.row;
    return row && Number.isSafeInteger(row) && row > 0 ? `${t("review.eu.row", {row})} · ${t(key)}` : t(key);
  }
  return preview ? t("review.eu.previewError") : errorMessage(reason, t("review.csvUploadError"));
}

export function CsvReviewHeader({queue, open, onClose, onReview, navigateToSettings}: CsvReviewProps) {
  const {t: tr} = useI18n();
  const {imports, isActive, openCsvBatch} = queue.review;
  const inputRef = useRef<HTMLInputElement>(null);
  const refreshOnClose = useRef(false);
  const [file, setFile] = useState<File | null>(null);
  const [accountId, setAccountId] = useState<number>();
  const [profileId, setProfileId] = useState<string>();
  const [detect, setDetect] = useState(false);
  const [proposal, setProposal] = useState<{preview: CsvImportPreview; confirmed: boolean} | null>(null);
  const currentPreview = useRef<() => boolean>(null);
  const {loading: reading, read, cancel, snapshot} = useLatestTask();
  const [uploading, upload, isUploading] = useAsyncAction();
  const [result, setResult] = useState<{batch: number; readError?: boolean} | {error: string} | null>(null);
  const uploaded = result && "batch" in result ? result : null;
  const ready = Boolean(imports);
  const account = imports?.accounts.find(({id}) => id === accountId) ?? imports?.accounts[0];
  const disabled = !file || !account || (!detect && !imports?.profiles.length) || proposal?.confirmed === false;
  const busy = reading || uploading;
  const showHints = detect && !proposal && !uploaded;
  const submitLabel = detect ? (proposal ? "review.eu.save" : "review.eu.preview") : "review.uploadCsv";

  function reset() {
    cancel();
    setProposal(null);
    setResult(null);
  }

  function closeDraft() {
    reset();
    if (file) return;
    setDetect(false);
    setAccountId(undefined);
    setProfileId(undefined);
  }

  useLayoutEffect(() => {
    if (isActive && open && ready) reveal(inputRef.current);
  }, [open, ready]);
  // Activity keeps the native file input alive while the sheet is hidden.
  useLayoutEffect(() => reset, [open, isActive, account?.id, cancel]);
  useLayoutEffect(() => {
    if (isActive && uploaded && !uploading) inputRef.current?.focus({preventScroll: true});
  }, [uploaded?.batch, uploading]);

  async function reviewBatch() {
    if (!uploaded) return;
    const sameDraft = snapshot();
    // Opening the new batch refreshes the catalog itself.
    refreshOnClose.current = false;
    setResult({batch: uploaded.batch});
    try {
      if (await openCsvBatch(uploaded.batch) && sameDraft()) {
        closeDraft();
        onReview();
        requestAnimationFrame(() => reveal(queue.detailRef.current));
      }
    } catch {
      if (sameDraft()) setResult({batch: uploaded.batch, readError: true});
    }
  }

  function checkFile(file: File) {
    // Lock synchronously until this selection is replaced, even before React renders the busy state.
    if (currentPreview.current?.()) return;
    void read(async (current, signal) => {
      currentPreview.current = current;
      try {
        const preview = await previewImport(file, signal);
        if (!current()) return;
        if (hasCsvSample(preview)) {
          setProposal({preview, confirmed: false});
          return;
        }
        setResult({error: t("review.eu.previewError")});
      } catch (reason) {
        if (!current()) return;
        setResult({error: csvError(reason, true)});
      }
      currentPreview.current = null;
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || busy || !open || !isActive) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
    setResult(null);
    if (detect && !proposal) return checkFile(file);
    const data = new FormData(event.currentTarget);
    data.set("file", file);
    if (proposal) {
      if (!currentPreview.current?.() || data.get("confirmed") !== "true") return;
      data.set("template", proposal.preview.template);
    }
    void upload(async () => {
      let batchId: number | undefined;
      try {
        const receipt = await importsApi.uploadImport(data);
        if (receipt?.ok === true && Number.isSafeInteger(receipt.batch?.id) && receipt.batch.id > 0) batchId = receipt.batch.id;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500 && reason.status !== 408) {
          setResult({error: csvError(reason)});
          return;
        }
      } finally {
        currentPreview.current = null;
        setProposal(null);
      }
      // The server may have committed even if the receipt was lost. Never offer a blind resubmit.
      queue.review.csvBatchesChanged();
      setFile(null);
      if (inputRef.current) inputRef.current.value = "";
      refreshOnClose.current = Boolean(batchId);
      if (!batchId) queue.review.refreshUploadedCsv();
      setResult(batchId ? {batch: batchId} : {error: t("review.csvUploadUncertain")});
    });
  }

  if (!open && !file && !result) return null;
  return <ActionSheet title={tr("nav.importCsv")} closeLabel={tr("review.closeCsvUpload")} onClose={() => {
    if (isUploading()) return;
    closeDraft();
    if (refreshOnClose.current) {
      refreshOnClose.current = false;
      queue.review.refreshUploadedCsv();
    }
    onClose();
  }}>
    {imports ? <form id="review-csv-upload" className="review-csv-upload" aria-busy={busy} onSubmit={submit}>
      {imports.accounts.length ? <FormField label={tr("dashboard.activationStepAccount")}>
        <Select name="account" required disabled={uploading} value={account?.id}
          onChange={(event) => {reset(); setAccountId(Number(event.target.value));}}>
          {imports.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormField> : <p className="review-csv-profile-help">{tr("review.noActiveAccountsImport")}</p>}
      {!detect && <FormField label={tr("review.profile")}>
        <Select name="profile" required defaultValue={profileId ?? imports.default_profile_id ?? undefined}
          key={imports.profiles.length ? "profiles" : "empty"} disabled={uploading || !imports.profiles.length}
          onChange={(event) => {reset(); setProfileId(event.target.value);}}>
          {imports.profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormField>}
      <Button variant="secondary" disabled={uploading} onClick={() => {reset(); setDetect(!detect);}}>
        {tr(detect ? "review.eu.manual" : "review.eu.detect")}
      </Button>
      {showHints && <p id="review-csv-hint" className="review-csv-profile-help">{tr("review.eu.hint")}</p>}
      <FilePicker label={tr("review.csvFile")} prompt={tr("review.chooseCsvFile")} fileName={file?.name} ref={inputRef}
        aria-describedby={showHints ? "review-csv-hint" : undefined}
        required disabled={uploading} accept=".csv,text/csv" onChange={(event) => {
          reset();
          setFile(event.target.files?.[0] ?? null);
        }} />
      {showHints && <small id="review-csv-preview-hint" className="review-csv-profile-help">{tr("review.eu.previewHint")}</small>}
      {proposal && account && <>
        <CsvPreview preview={proposal.preview} account={account.name} privateAmounts={queue.privateAmounts} />
        <label className="check-row">
          <input type="checkbox" name="confirmed" value="true" required disabled={uploading} checked={proposal.confirmed}
            onChange={(event) => setProposal({...proposal, confirmed: event.target.checked})} />
          {tr("review.eu.confirm")}
        </label>
      </>}
      <Button variant="primary" type="submit" disabled={disabled} aria-disabled={busy || disabled || undefined}
        aria-describedby={showHints ? "review-csv-preview-hint" : undefined}
        aria-busy={busy || undefined}>{tr(uploading ? "review.uploadingCsv" : reading ? "review.eu.reading" : submitLabel)}</Button>
      {result && "error" in result && <p className="review-csv-upload-error" role="alert">{result.error}</p>}
      {!detect && imports.profiles.length > 0 && <TextButton disabled={uploading} onClick={() => navigateToSettings(new URLSearchParams("settings_section=imports"))}>
        {tr("review.manageCsvProfiles")}
      </TextButton>}
      {!detect && !imports.profiles.length && <div className="review-csv-profile-help">{tr("review.needCsvProfile")} <Button
        variant="secondary" type="button" onClick={() => navigateToSettings(new URLSearchParams("settings_section=imports"))}>{tr("review.goToImportSettings")}</Button></div>}
      {uploaded && <div className="review-csv-upload-success" role="status">
        <span>{tr("review.csvUploaded")}</span>
        <Button variant="secondary" type="button" onClick={reviewBatch}>{tr("review.reviewBatch")}</Button>
        {uploaded.readError && <>
          <span role="alert">{tr("review.csvSavedLoadError")}</span>
          <Button variant="secondary" type="button" onClick={reviewBatch}>{tr("review.retryRead")}</Button>
        </>}
      </div>}
    </form> : <LoadingPanel label={tr("review.loadingCsvMeta")} />}
  </ActionSheet>;
}
