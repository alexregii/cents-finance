import {useEffect, useEffectEvent, useRef, useState, type FormEvent} from "react";
import {Building2, Loader2} from "lucide-react";
import {ApiError} from "../../shared/api/client";
import {ErrorBanner, LoadingPanel} from "../../shared/components/ui";
import {useLatestTask} from "../../shared/hooks/useLatestRead";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {errorMessage} from "../../shared/lib/errors";
import {t, useI18n} from "../../shared/i18n/catalog";
import {Button} from "../../ui/controls/Button";
import {FormField, Input, Select} from "../../ui/controls/FormField";
import {accountsApi} from "./api";
import type {BankDirectory} from "./types";

type Directory = Pick<BankDirectory, "country" | "countries" | "banks"> & {error?: string};

function browserRegion() {
  try {
    return new Intl.Locale(navigator.language).region || "";
  } catch {
    return "";
  }
}

function normalize(name: string) {
  return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

export function useBankConnectionConnect(enabled: boolean, returnTo: string) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const {loading, read, cancel, snapshot} = useLatestTask();
  const [choice, select] = useState("");
  const [search, setSearch] = useState("");
  const [connecting, authorize] = useAsyncAction();
  const focusOnRetry = useRef(false);
  const term = normalize(search);
  const matches = directory?.banks.filter(bank => normalize(bank.name).includes(term)) ?? [];
  const selected = choice || matches[0]?.name || "";

  const load = (country: string, trigger?: HTMLButtonElement) => read(async (current, signal) => {
    trigger?.focus({preventScroll: true});
    select("");
    setSearch("");
    if (!trigger && directory) setDirectory({country, countries: directory.countries, banks: []});
    try {
      const result = await accountsApi.bankConnectOptions(country, signal);
      if (!current()) return;
      focusOnRetry.current = trigger === document.activeElement;
      setDirectory(result);
    } catch (reason) {
      if (!current()) return;
      // A single market may be down while others are still available.
      const info = reason instanceof ApiError ? reason.payload as Partial<Directory> : undefined;
      setDirectory({country: info?.country ?? country, countries: info?.countries ?? directory?.countries ?? [],
        banks: [], error: errorMessage(reason, t("accounts.bankDirError"))});
    }
  });

  const open = useEffectEvent(() => {
    if (!directory?.banks.length) void load(directory?.country || browserRegion());
  });
  useEffect(() => {
    if (!enabled) return;
    open();
    return cancel;
  }, [enabled, cancel]);

  const selectRef = (input: HTMLSelectElement | null) => {
    if (!input || !focusOnRetry.current) return;
    focusOnRetry.current = false;
    input.focus({preventScroll: true});
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const bank = matches.find(item => item.name === selected);
    if (!enabled || loading || !directory || !bank || bank.country !== directory.country) return;
    event.currentTarget.querySelector<HTMLButtonElement>("button[type=submit]")?.focus({preventScroll: true});
    void authorize(async () => {
      const current = snapshot();
      setDirectory({...directory, error: undefined});
      try {
        const {url} = await accountsApi.startBankConnect({bank_name: bank.name, bank_country: bank.country, return_to: returnTo});
        if (current()) window.location.assign(url);
      } catch (reason) {
        if (current()) setDirectory({...directory, error: errorMessage(reason, t("accounts.bankStartError"))});
      }
    });
  };
  return {directory, loading, load, selected, select, selectRef, connecting, submit, matches, search, setSearch};
}

export function BankConnectForm({directory, loading, load, selected, select, selectRef, connecting, submit,
  matches, search, setSearch}: ReturnType<typeof useBankConnectionConnect>) {
  const {t: tr, locale} = useI18n();
  if (!directory) return <LoadingPanel label={tr("accounts.loadingBanks")} />;
  const {country, countries, banks, error} = directory;
  const names = new Intl.DisplayNames(locale, {type: "region"});
  const options = (countries ?? [country]).map(code => ({code, name: names.of(code) || code}))
    .sort((a, b) => a.name.localeCompare(b.name, locale));

  return <form className="entry-form" onSubmit={submit}>
    {options.length > 0 && <FormField label={tr("accounts.bankCountry")} fullWidth>
      <Select value={country} onChange={(event) => void load(event.target.value)} disabled={connecting || options.length === 1}>
        {options.map(({code, name}) => <option key={code} value={code}>{name}</option>)}
      </Select>
    </FormField>}
    {!banks.length ? <>
      {error ? <ErrorBanner message={error} /> : <div role="status" className="empty-state empty-state--plain">
        {tr(loading ? "accounts.loadingBanks" : "accounts.noBanksAvailable")}
      </div>}
      <Button type="button" variant="secondary" aria-disabled={loading || undefined} aria-busy={loading || undefined}
        onClick={(event) => {if (!loading) void load(country, event.currentTarget);}}>
        {tr(error ? (loading ? "accounts.loadingBanks" : "accounts.retryBanks") : (loading ? "accounts.checkingBanks" : "accounts.refreshBanks"))}
      </Button>
    </> : <>
      {banks.length > 12 && <FormField label={tr("accounts.findBank")} fullWidth>
        <Input type="search" autoComplete="off" value={search} disabled={connecting}
          onKeyDown={event => {if (event.key === "Enter") event.preventDefault();}}
          onChange={event => {select(""); setSearch(event.target.value);}} />
      </FormField>}
      {matches.length ? <FormField label={tr("accounts.bank")} fullWidth>
        <Select ref={selectRef} value={selected} onChange={(event) => select(event.target.value)} disabled={connecting}>
          {matches.map(bank => <option key={bank.name} value={bank.name}>{bank.name}</option>)}
        </Select>
      </FormField> : <p role="status">{tr("accounts.noBankMatch")}</p>}
      <p className="account-form-note" role={error ? "alert" : undefined}>
        {error || tr("accounts.bankAppHint")}
      </p>
      <Button variant="primary" fullWidth type="submit" disabled={!selected} aria-disabled={connecting || undefined} aria-busy={connecting || undefined}>
        {connecting ? <Loader2 aria-hidden="true" className="spin" /> : <Building2 aria-hidden="true" />}
        {tr(connecting ? "accounts.redirecting" : "accounts.authorizeBank")}
      </Button>
    </>}
  </form>;
}
