import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {LoadingPanel} from "../../shared/components/ui";
import {importsApi} from "../../shared/api/imports";
import {errorMessage} from "../../shared/lib/errors";
import {Button, TextButton} from "../../ui/controls/Button";
import {FilePicker, FormField, Select} from "../../ui/controls/FormField";
import type {useCsvQueue} from "./CsvReviewControls";
import {t, useI18n} from "../../shared/i18n/catalog";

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

export function CsvReviewHeader({queue, open, onClose, onReview, navigateToSettings}: CsvReviewProps) {
  const {t: tr} = useI18n();
  const {imports, isActive, openCsvBatch} = queue.review;
  const inputRef = useRef<HTMLInputElement>(null);
  const refreshOnClose = useRef(false);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, upload] = useAsyncAction();
  const [result, setResult] = useState<{batch: number; readError?: boolean} | {error: string} | null>(null);
  const uploaded = result && "batch" in result ? result : null;
  const ready = Boolean(imports);
  const disabled = !file || !imports?.accounts.length || !imports.profiles.length;

  useLayoutEffect(() => {
    if (isActive && open && ready) reveal(inputRef.current);
  }, [open, ready]);
  useLayoutEffect(() => {
    if (isActive && uploaded && !uploading) inputRef.current?.focus({preventScroll: true});
  }, [uploaded?.batch, uploading]);

  async function reviewBatch() {
    if (!uploaded) return;
    // Opening the new batch refreshes the catalog itself.
    refreshOnClose.current = false;
    setResult({batch: uploaded.batch});
    try {
      if (await openCsvBatch(uploaded.batch)) {
        onReview();
        setResult(null);
        requestAnimationFrame(() => reveal(queue.detailRef.current));
      }
    } catch {
      setResult({batch: uploaded.batch, readError: true});
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const data = new FormData(event.currentTarget);
    data.set("file", file);
    void upload(async () => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
      setResult(null);
      try {
        const {batch} = await importsApi.uploadImport(data);
        queue.review.csvBatchesChanged();
        refreshOnClose.current = true;
        setResult({batch: batch.id});
        setFile(null);
        if (inputRef.current) inputRef.current.value = "";
      } catch (reason) {
        setResult({error: errorMessage(reason, t("review.csvUploadError"))});
      }
    });
  }

  if (!open && !file && !result) return null;
  return <ActionSheet title={tr("nav.importCsv")} closeLabel={tr("review.closeCsvUpload")} onClose={() => {
    if (uploading) return;
    if (refreshOnClose.current) {
      refreshOnClose.current = false;
      queue.review.refreshUploadedCsv();
    }
    onClose();
  }}>
    {imports ? <form id="review-csv-upload" className="review-csv-upload" aria-busy={uploading} onSubmit={submit}>
      {imports.accounts.length ? <FormField label={tr("dashboard.activationStepAccount")}>
        <Select name="account" required disabled={uploading}>
          {imports.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormField> : <p className="review-csv-profile-help">{tr("review.noActiveAccountsImport")}</p>}
      <FormField label={tr("review.profile")}>
        <Select name="profile" required defaultValue={imports.default_profile_id ?? undefined}
          key={imports.profiles.length ? "profiles" : "empty"} disabled={uploading || !imports.profiles.length}>
          {imports.profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </FormField>
      {imports.profiles.length > 0 && <TextButton disabled={uploading} onClick={() => navigateToSettings(new URLSearchParams("settings_section=imports"))}>
        {tr("review.manageCsvProfiles")}
      </TextButton>}
      <FilePicker label={tr("review.csvFile")} prompt={tr("review.chooseCsvFile")} fileName={file?.name} ref={inputRef}
        required disabled={uploading} accept=".csv,text/csv" onChange={(event) => {
          setResult(null);
          setFile(event.target.files?.[0] ?? null);
        }} />
      <Button variant="primary" type="submit" disabled={disabled} aria-disabled={uploading || disabled || undefined}
        aria-busy={uploading || undefined}>{tr(uploading ? "review.uploadingCsv" : "review.uploadCsv")}</Button>
      {!imports.profiles.length && <div className="review-csv-profile-help">{tr("review.needCsvProfile")} <Button
        variant="secondary" type="button" onClick={() => navigateToSettings(new URLSearchParams("settings_section=imports"))}>{tr("review.goToImportSettings")}</Button></div>}
      {result && "error" in result && <p className="review-csv-upload-error" role="alert">{result.error}</p>}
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
