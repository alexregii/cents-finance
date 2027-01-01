import {useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {useRetryFocus} from "../../shared/hooks/useRetryFocus";
import {LoadingPanel} from "../../shared/components/ui";
import {ApiError} from "../../shared/api/client";
import {importsApi, previewImport} from "../../shared/api/imports";
import {errorMessage} from "../../shared/lib/errors";
import type {CsvImportPreview, CsvLayout} from "../../shared/model/imports";
import {Button, TextButton} from "../../ui/controls/Button";
import {FilePicker, FormField, Select} from "../../ui/controls/FormField";
import {CsvColumns} from "./CsvColumns";
import {CsvPreview, validPreview} from "./CsvPreview";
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

function csvChoice<T extends {id: number}>(items: T[] | undefined, id?: number, defaultId?: number | null) {
  if (id !== undefined) return items?.find(item => item.id === id);
  return items?.find(item => item.id === defaultId) ?? items?.[0];
}

function CsvSourceSelect({name, items, value, disabled, onChange}: {
  name: "account" | "profile";
  items: {id: number; name: string}[];
  value?: number;
  disabled: boolean;
  onChange: (id: number) => void;
}) {
  const {t} = useI18n();
  const label = t(name === "account" ? "dashboard.activationStepAccount" : "review.profile");
  const missing = items.length > 0 && value === undefined;
  const errorId = missing ? `review-csv-${name}-error` : undefined;
  return <FormField label={label} errorId={errorId} error={missing && <span className="review-csv-upload-error" role="alert">
    {t(name === "account" ? "review.csvAccountUnavailable" : "review.csvProfileUnavailable")}
  </span>}>
    <Select name={name} required disabled={disabled || !items.length} value={value ?? ""}
      aria-label={label} aria-invalid={missing || undefined} aria-describedby={errorId}
      onChange={event => onChange(Number(event.target.value))}>
      {missing && <option value="" disabled>{t("common.unavailable")}</option>}
      {items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </Select>
  </FormField>;
}

export function CsvReviewHeader({queue, open, onClose, onReview, navigateToSettings}: CsvReviewProps) {
  const {t: tr} = useI18n();
  const {imports, isActive, openCsvBatch, csvOptionsStatus} = queue.review;
  const inputRef = useRef<HTMLInputElement>(null);
  const refreshOnClose = useRef(false);
  const [file, setFile] = useState<File | null>(null);
  const [accountId, setAccountId] = useState<number>();
  const [profileId, setProfileId] = useState<number>();
  const [mode, setMode] = useState<"saved" | "inspect" | "detect">("saved");
  const detect = mode === "detect";
  const [proposal, setProposal] = useState<{preview: CsvImportPreview; confirmed: boolean} | null>(null);
  const [panel, setPanel] = useState<"columns" | "balance" | null>(null);
  const [layout, setLayout] = useState<Partial<CsvLayout> | null>(null);
  const currentPreview = useRef<() => boolean>(null);
  const {loading: reading, read, cancel, snapshot} = useLatestTask();
  const [uploading, upload, isUploading] = useAsyncAction();
  const [result, setResult] = useState<{batch: number; readError?: boolean} | {error: string} | null>(null);
  const uploaded = result && "batch" in result ? result : null;
  const ready = Boolean(imports);
  const account = csvChoice(imports?.accounts, accountId);
  const profile = detect ? undefined : csvChoice(imports?.profiles, profileId, imports?.default_profile_id);
  const inspecting = mode !== "saved";
  const sourceReady = csvOptionsStatus === "ready" && !!account && (detect || !!profile);
  const disabled = !file || !sourceReady || proposal?.confirmed === false;
  const retryOptions = useRetryFocus(queue.review.reload, {
    active: isActive && open, loading: csvOptionsStatus === "loading",
    target: "#review-csv-upload [aria-invalid=true], #review-csv-upload input[type=file]",
  });
  const busy = reading || uploading;
  const showHints = inspecting && !proposal && !uploaded;
  const submitLabel = inspecting ? (proposal?.preview.preview_id ? "review.eu.save" : "review.eu.preview") : "review.uploadCsv";

  function reset() {
    cancel();
    setPanel(null);
    setLayout(null);
    setProposal(null);
    setResult(null);
  }

  function closeDraft() {
    reset();
    if (file) return;
    setMode("saved");
    setAccountId(undefined);
    setProfileId(undefined);
  }

  useLayoutEffect(() => {
    if (isActive && open && ready) reveal(inputRef.current);
  }, [open, ready]);
  // Activity keeps the native file input alive while the sheet is hidden.
  useLayoutEffect(() => reset, [open, isActive, account?.id, profile?.id, cancel]);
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

  function checkFile(file: File, next: Partial<CsvLayout>, editing = false) {
    if (!sourceReady || uploading || (!editing && currentPreview.current?.())) return;
    setLayout(next);
    setResult(null);
    setProposal(previous => previous && {...previous, confirmed: false});
    const body = new FormData();
    body.set("file", file);
    body.set("account", String(account.id));
    if (profile) body.set("profile", String(profile.id));
    body.set("layout", JSON.stringify(next));
    void read(async (current, signal) => {
      currentPreview.current = current;
      try {
        const preview = await previewImport(body, signal);
        if (!current()) return;
        if (validPreview(preview)) {
          setProposal({preview, confirmed: false});
          return;
        }
        setResult({error: t("review.eu.previewError")});
      } catch (reason) {
        if (!current()) return;
        setResult({error: csvError(reason, true)});
      }
      setProposal(null);
      currentPreview.current = null;
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (panel || disabled || busy || !open || !isActive) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
    setResult(null);
    if (inspecting && !proposal) return checkFile(file, layout ?? {});
    const data = new FormData(event.currentTarget);
    data.set("file", file);
    if (proposal) {
      if (!currentPreview.current?.() || data.get("confirmed") !== "true") return;
      if (!proposal.preview.preview_id || !layout) return;
      data.set("preview_id", proposal.preview.preview_id);
      data.set("layout", JSON.stringify(layout));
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
      setLayout(null);
      setFile(null);
      if (!detect) setMode("saved");
      if (inputRef.current) inputRef.current.value = "";
      refreshOnClose.current = Boolean(batchId);
      if (!batchId) queue.review.refreshUploadedCsv();
      setResult(batchId ? {batch: batchId} : {error: t("review.csvUploadUncertain")});
    });
  }

  if (!open && !file && !result) return null;
  const scan = proposal?.preview.inspection;
  const suggestion = scan?.suggested_header;
  const back = () => setPanel(null);
  return <ActionSheet className="review-csv-sheet" title={tr(panel === "columns" ? "review.eu.columns" : panel === "balance" ? "review.eu.check" : "nav.importCsv")}
    closeLabel={tr(panel ? "common.back" : "review.closeCsvUpload")} onClose={() => {
    if (panel) return back();
    if (isUploading()) return;
    closeDraft();
    if (refreshOnClose.current) {
      refreshOnClose.current = false;
      queue.review.refreshUploadedCsv();
    }
    onClose();
  }}>
    {imports ? <form id="review-csv-upload" className="review-csv-upload" aria-busy={busy} onSubmit={submit}>
      <div className="review-csv-source" hidden={!!panel}>
        {imports.accounts.length ? <CsvSourceSelect name="account" items={imports.accounts} value={account?.id}
          disabled={uploading} onChange={id => {reset(); setAccountId(id);}} />
          : <p className="review-csv-profile-help">{tr("review.noActiveAccountsImport")}</p>}
        {!detect && <CsvSourceSelect name="profile" items={imports.profiles} value={profile?.id}
          disabled={uploading} onChange={id => {reset(); setProfileId(id);}} />}
        <Button variant="secondary" disabled={uploading} onClick={() => {reset(); setMode(detect ? "saved" : "detect");}}>
          {tr(detect ? "review.eu.manual" : "review.eu.detect")}
        </Button>
        {detect && showHints && <p id="review-csv-hint" className="review-csv-profile-help">{tr("review.eu.hint")}</p>}
        <FilePicker label={tr("review.csvFile")} prompt={tr("review.chooseCsvFile")} fileName={file?.name} ref={inputRef}
          aria-describedby={detect && showHints ? "review-csv-hint" : undefined}
          required disabled={uploading} accept=".csv,text/csv" onChange={(event) => {
            reset();
            const next = event.target.files?.[0] ?? null;
            // Pin even the displayed defaults to this file across a catalog refresh.
            if (next && account) setAccountId(account.id);
            if (next && profile) setProfileId(profile.id);
            setFile(next);
          }} />
        {file && csvOptionsStatus === "loading" && <p role="status" className="review-csv-profile-help">{tr("review.loadingCsvMeta")}</p>}
        {file && csvOptionsStatus === "error" && <div className="review-csv-profile-help">
          <span className="review-csv-upload-error" role="alert">{tr("review.csvOptionsError")}</span>
          <Button variant="secondary" onClick={retryOptions}>{tr("review.retryRead")}</Button>
        </div>}
        {showHints && <small id="review-csv-preview-hint" className="review-csv-profile-help">{tr("review.eu.previewHint")}</small>}
        {file && !inspecting && profile && <TextButton disabled={busy || !sourceReady}
          onClick={() => {setMode("inspect"); checkFile(file, {});}}>{tr("review.eu.preview")}</TextButton>}
      </div>
      {!panel && file && layout && !reading && <>
        {suggestion && <Button variant="secondary" disabled={uploading || !sourceReady}
          onClick={() => checkFile(file, {header: suggestion, delimiter: scan?.layout.delimiter}, true)}>
          {tr("review.eu.useHeader", {row: suggestion})}
        </Button>}
        <TextButton disabled={uploading} onClick={() => setPanel("columns")}>{tr("review.eu.columns")}</TextButton>
      </>}
      {panel === "columns" && file && layout && <CsvColumns request={layout} scan={proposal?.preview.inspection}
        profile={profile} disabled={uploading || !sourceReady} privateAmounts={queue.privateAmounts}
        onChange={next => checkFile(file, next, true)} />}
      {proposal && !reading && <CsvPreview preview={proposal.preview} panel={panel} disabled={uploading}
        onCheck={() => setPanel("balance")} profile={profile} privateAmounts={queue.privateAmounts} />}
      {panel && <Button variant="secondary" onClick={back} disabled={reading}>{tr(reading ? "review.eu.reading" : "review.eu.preview")}</Button>}
      {!panel && proposal?.preview.preview_id && !reading && <>
        <label className="check-row">
          <input type="checkbox" name="confirmed" value="true" required disabled={uploading} checked={proposal.confirmed}
            onChange={(event) => setProposal({...proposal, confirmed: event.target.checked})} />
          {tr("review.eu.confirm")}
        </label>
      </>}
      {!panel && (!proposal || proposal.preview.preview_id || busy) && <Button variant="primary" type="submit" disabled={disabled} aria-disabled={busy || disabled || undefined}
        aria-describedby={showHints ? "review-csv-preview-hint" : undefined}
        aria-busy={busy || undefined}>{tr(uploading ? "review.uploadingCsv" : reading ? "review.eu.reading" : submitLabel)}</Button>}
      {result && "error" in result && <p className="review-csv-upload-error" role="alert">{result.error}</p>}
      {!panel && !detect && imports.profiles.length > 0 && <TextButton disabled={uploading} onClick={() => navigateToSettings(new URLSearchParams("settings_section=imports"))}>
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
