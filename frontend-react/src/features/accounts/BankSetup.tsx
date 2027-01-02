import {useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {ArrowRight, Copy, Download, ExternalLink, ShieldCheck} from "lucide-react";
import {Button, ButtonLink} from "../../ui/controls/Button";
import {FormField, Input} from "../../ui/controls/FormField";
import {ApiError} from "../../shared/api/client";
import {ErrorBanner, LoadingPanel} from "../../shared/components/ui";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {accountsApi, type BankSetupInfo} from "./api";

export function BankSetup({onReady}: {onReady: () => Promise<void>}) {
  const {t} = useI18n();
  const [info, setInfo] = useState<BankSetupInfo & {resumed?: boolean}>();
  const [error, setError] = useState("");
  const [busy, run] = useAsyncAction();
  const {loading, read} = useLatestTask(true);
  const [linking, setLinking] = useState(false);
  const callback = useRef<HTMLTextAreaElement>(null);
  const [activated, setActivated] = useState(false);
  const [copied, setCopied] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const password = useRef<HTMLInputElement>(null);

  const act = (work: () => Promise<void>) => void run(async () => {
    setError("");
    try {await work();} catch (reason) {setError(errorMessage(reason, t("api.bank_check")));}
  });
  const check = () => void read(async (current, signal) => {
    setInfo(undefined);
    setLinking(false);
    setCopied(false);
    try {
      const result = await accountsApi.bankSetup(signal);
      if (!current()) return;
      setInfo({...result, resumed: Boolean(result.certificate && !result.revalidate)});
      setError("");
    } catch (reason) {
      if (!current()) return;
      // Activation may have succeeded even if its response was lost.
      if (reason instanceof ApiError && reason.code === "bank_exists") {
        setActivated(true);
        act(onReady);
      } else setError(errorMessage(reason, t("api.bank_check")));
    }
  });
  const initialCheck = useEffectEvent(check);
  useEffect(() => {initialCheck();}, []);
  useLayoutEffect(() => {title.current?.focus();}, [info, linking]);
  useLayoutEffect(() => {
    if (error && !busy) (password.current ?? retry.current)?.focus();
  }, [error, busy, linking]);

  const activate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (password.current) password.current.value = "";
    act(async () => {
      await accountsApi.activateBank({id: String(values.get("id")).trim(), password: String(values.get("password"))});
      setActivated(true);
      await onReady();
    });
  };
  if (activated) return <div className="accounts-bank-setup">
    <p role="status">{t("bankSetup.activated")}</p>
    {error && <Button ref={retry} variant="secondary" disabled={busy} onClick={() => act(onReady)}>{t("common.retry")}</Button>}
  </div>;
  const failure = error && <>
    <ErrorBanner message={error} />
    {(!info?.certificate || linking) && <Button ref={retry} variant="secondary" aria-busy={loading || undefined}
      aria-disabled={loading || undefined} onClick={() => {if (!loading) check();}}>
      {t(loading ? "bankSetup.loading" : "bankSetup.retry")}
    </Button>}
  </>;
  if (!info || (!info.certificate && error)) return failure
    ? <div className="accounts-bank-setup">{failure}</div> : <LoadingPanel label={t("bankSetup.loading")} />;
  const registered = <Button variant="primary" onClick={() => {setError(""); setLinking(true);}}>
    <span>{t(info.revalidate ? "bankSetup.updated" : "bankSetup.registered")}</span><ArrowRight aria-hidden="true" />
  </Button>;
  return <div className="accounts-bank-setup">
    <h3 ref={title} tabIndex={-1}>{t(info.revalidate ? "bankSetup.revalidate" : linking ? "bankSetup.link" : info.certificate ? "bankSetup.register" : "bankSetup.personal")}</h3>
    {!info.certificate ? <>
      <p>{t("bankSetup.scope")}</p>
      <p>{t("bankSetup.private")}</p>
      <Button variant="primary" loading={busy} loadingLabel={t("bankSetup.preparing")}
        onClick={() => act(async () => setInfo(await accountsApi.prepareBank()))}>
        <ShieldCheck aria-hidden="true" />{t("bankSetup.prepare")}
      </Button>
    </> : !linking ? <>
      {info.resumed && <><p>{t("bankSetup.resume")}</p>{registered}</>}
      <p>{t(info.revalidate ? "bankSetup.updateRedirect" : "bankSetup.upload")}</p>
      {!info.revalidate && <ButtonLink variant="secondary" href={`data:application/x-pem-file;charset=utf-8,${encodeURIComponent(info.certificate)}`}
        download="cents-public.crt"><Download aria-hidden="true" />{t("bankSetup.download")}</ButtonLink>}
      <div className="accounts-bank-address">
        <FormField label={t("bankSetup.callback")}>
          <textarea className="ui-textarea" rows={3} ref={callback} readOnly value={info.callback}
            onFocus={event => event.target.select()} />
        </FormField>
        <Button variant="secondary" onClick={async () => {
          try {
            await navigator.clipboard.writeText(info.callback);
            setError("");
            setCopied(true);
          } catch {
            callback.current?.focus();
            callback.current?.select();
            setError(t("bankSetup.select"));
          }
        }}><Copy aria-hidden="true" /><span aria-live="polite">{t(copied ? "bankSetup.copied" : "bankSetup.copy")}</span></Button>
      </div>
      <ButtonLink variant="secondary" target="_blank" rel="noreferrer" href="https://enablebanking.com/cp/applications">
        <span>{t("bankSetup.panel")}</span><ExternalLink aria-hidden="true" />
      </ButtonLink>
      {!info.resumed && registered}
    </> : <>
      {info.revalidate ? <p>{t("bankSetup.sameId")}</p> : <>
      <p>{t("bankSetup.authorize")}</p>
      <a href="https://enablebanking.com/docs/api/linked-accounts/" target="_blank" rel="noreferrer">{t("bankSetup.how")}</a>
      </>}
      <form onSubmit={activate}>
        <FormField label={t("bankSetup.id")}>
          <Input name="id" required maxLength={36} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy} />
        </FormField>
        <FormField label={t("bankSetup.password")}>
          <Input ref={password} name="password" type="password" required autoComplete="current-password" disabled={busy} />
        </FormField>
        <Button type="submit" variant="primary" loading={busy} loadingLabel={t("bankSetup.validating")}>{t("bankSetup.validate")}</Button>
        <Button variant="secondary" disabled={busy} onClick={() => {setLinking(false); setError("");}}>{t("setup.back")}</Button>
      </form>
    </>}
    {failure}
  </div>;
}
