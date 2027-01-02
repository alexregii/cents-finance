import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from "react";
import {ArrowLeft, ArrowRight, Check, Clock3, Eye, EyeOff, LockKeyhole, ShieldCheck, Wallet} from "lucide-react";
import {Button, IconButton} from "../../ui/controls/Button";
import {useI18n, type MessageKey} from "../../shared/i18n/catalog";
import {LanguageSelector} from "../../shared/i18n/LanguageSelector";
import {parseMoneyInput, supportedTimeZone} from "../../format";
import {TimeZonePicker} from "./TimeZonePicker";
import type {SetupOptions} from "./api";

const stages = [
  {name: "setup.region", title: "auth.setupTitle", body: "auth.setupSubtitle", Icon: Clock3},
  {name: "setup.wallet", title: "setup.accountTitle", body: "auth.startHint", Icon: Wallet},
  {name: "setup.security", title: "setup.securityTitle", body: "auth.setupNote", Icon: LockKeyhole},
] as const;

function passwordChecks(value: string) {
  const length = Array.from(value).length;
  return {length: length >= 8 && length <= 1024, letters: /\p{Lu}/u.test(value) && /\p{Ll}/u.test(value),
    digit: /[0-9]/.test(value), symbol: /[^\p{L}\p{N}\s\p{Cc}]/u.test(value)};
}

function LocalTime({zone}: {zone: string}) {
  const {intlLocale} = useI18n();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 10000);
    return () => window.clearInterval(timer);
  }, []);
  const clock = new Intl.DateTimeFormat("en-GB", {timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
  const [hours, minutes] = clock.format(now).split(":").map(Number);
  return <div className="setup-clock">
    <svg viewBox="0 0 80 80" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round">
      <circle cx="40" cy="40" r="38" strokeOpacity=".35" />
      {Array.from({length: 12}, (_, i) => <path key={i} d="M40 7v3" transform={`rotate(${i * 30} 40 40)`} />)}
      <path d="M40 40V22" strokeWidth="4" transform={`rotate(${hours * 30 + minutes / 2} 40 40)`} />
      <path d="M40 40V14" strokeWidth="2" transform={`rotate(${minutes * 6} 40 40)`} />
      <circle cx="40" cy="40" r="2" fill="currentColor" />
    </svg>
    <div><strong>{clock.format(now)}</strong>
      <span>{new Intl.DateTimeFormat(intlLocale, {timeZone: zone, weekday: "long", day: "numeric", month: "long"}).format(now)}</span>
    </div>
  </div>;
}

export function SetupWizard({busy, error, codeRequired, onSetup}: {
  busy: boolean;
  error: string;
  codeRequired: boolean;
  onSetup: (username: string, password: string, setup: SetupOptions) => void;
}) {
  const {t, locale} = useI18n();
  const [step, setStep] = useState(0);
  const [zone, setZone] = useState(() => supportedTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [editingZone, setEditingZone] = useState(false);
  const [direction, setDirection] = useState("forward");
  const [account, setAccount] = useState("");
  const [opening, setOpening] = useState("");
  const [visible, setVisible] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [issue, setIssue] = useState<MessageKey>();
  const [checks, setChecks] = useState({...passwordChecks(""), match: false});
  const title = useRef<HTMLHeadingElement>(null);
  const stage = stages[step];
  const last = step === stages.length - 1;
  useLayoutEffect(() => {
    title.current?.focus({preventScroll: true});
    if (window.scrollY > 0) window.scrollTo(0, 0);
  }, [step]);
  function move(next: number) {
    setIssue(undefined);
    setVisible(false);
    setChecks({...passwordChecks(""), match: false});
    setSubmitted(false);
    setDirection(next > step ? "forward" : "back");
    setStep(next);
  }
  function updateChecks(form: HTMLFormElement) {
    const fields = new FormData(form);
    const password = String(fields.get("password") ?? "");
    setChecks({...passwordChecks(password), match: Boolean(password) && password === fields.get("confirmPassword")});
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || editingZone) return;
    const name = account.trim();
    const raw = opening.trim();
    const amount = parseMoneyInput(raw);
    if (step === 1) {
      if (!name && (raw || account)) return setIssue("api.setup_account");
      // Never round an extra decimal or silently discard a misplaced separator.
      const valid = /^-?(?:\d{1,12}(?:[.,]\d{1,2})?|\d{1,3}(?:\.\d{3}){1,3},\d{1,2}|\d{1,3}(?:,\d{3}){1,3}\.\d{1,2})$/;
      const groupedWithSpaces = /^-?\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,3}(?:,\d{1,2})?$/;
      if (raw && (amount === null || !(valid.test(raw) || groupedWithSpaces.test(raw)))) return setIssue("api.setup_balance");
    }
    if (!last) return move(step + 1);
    const form = event.currentTarget;
    const fields = new FormData(form);
    const username = String(fields.get("username") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    if (!/^[\p{L}\p{N}@.+_-]+$/u.test(username)) return setIssue("api.invalid_username");
    if (!Object.values(passwordChecks(password)).every(Boolean)) return setIssue("api.password_policy");
    if (password !== fields.get("confirmPassword")) return setIssue("auth.passwordMismatch");
    const options = {language: locale, time_zone: zone, ...(name ? {account_name: name, opening_balance: String(amount ?? 0)} : {}),
      ...(codeRequired ? {setup_code: String(fields.get("setup_code") ?? "").trim()} : {})};
    setIssue(undefined);
    setVisible(false);
    // Keep credentials out of React state, drafts, URLs and earlier steps.
    form.querySelectorAll<HTMLInputElement>("input:not([name=username])").forEach(input => {input.value = "";});
    updateChecks(form);
    setSubmitted(true);
    onSetup(username, password, options);
  };
  const problem = issue ? t(issue) : last && submitted ? error : "";
  return <main className="auth-screen setup-screen" id="main-content">
    <div className="setup-layout">
      <header className="auth-topbar">
        <div className="auth-brand"><img width="38" src="/brand/logo.svg?v=3" alt="" /><strong>Cents</strong></div>
        <LanguageSelector className="auth-language" />
      </header>
      <ol className="setup-progress" aria-label={t("setup.progress")}>
        {stages.map(({name, Icon}, index) => <li key={name} aria-current={index === step ? "step" : undefined} data-complete={index < step}>
          {index < step ? <Check aria-hidden="true" /> : <Icon aria-hidden="true" />}<span>{t(name)}</span>
        </li>)}
      </ol>
      <section key={step} data-direction={direction} className="setup-stage" aria-labelledby="setup-title">
        <h1 id="setup-title" tabIndex={-1} ref={title}>{t(stage.title)}</h1>
        <p>{t(stage.body)}</p>
        <form className="auth-form" onSubmit={submit}
          onInput={event => {setSubmitted(false); setIssue(undefined); if (last) updateChecks(event.currentTarget);}}>
          {step === 0 && <>
            {!editingZone && <LocalTime zone={zone} />}
            <TimeZonePicker zone={zone} onSelect={setZone} open={editingZone} onOpen={setEditingZone} />
          </>}
          {step === 1 && <>
            <label className="ui-field">
              <span className="ui-field__label">{t("auth.accountName")}</span>
              <input className="ui-input" name="account_name" value={account} onChange={e => setAccount(e.target.value)}
                maxLength={80} autoComplete="off" placeholder={t("setup.accountExample")} />
            </label>
            <label className="ui-field">
              <span className="ui-field__label">{t("auth.opening")}</span>
              <input className="ui-input" name="opening_balance" inputMode="decimal" autoComplete="off" placeholder="0"
                value={opening} onChange={e => setOpening(e.target.value)} />
            </label>
            <p className="setup-hint"><ShieldCheck aria-hidden="true" />{t("setup.manual")}</p>
          </>}
          {last && <>
            {codeRequired && <label className="ui-field"><span className="ui-field__label">{t("setup.code")}</span>
              <input className="ui-input" name="setup_code" type="password" autoComplete="one-time-code" required disabled={busy} maxLength={128} />
            </label>}
            <label className="ui-field"><span className="ui-field__label">{t("auth.username")}</span>
              <input className="ui-input" name="username" required autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={150} disabled={busy} />
            </label>
            <div className="ui-field">
              <label className="ui-field__label" htmlFor="owner-password">{t("auth.password")}</label>
              <div className="setup-secret">
                <input id="owner-password" className="ui-input" type={visible ? "text" : "password"} name="password"
                  required autoComplete="new-password" maxLength={1024} disabled={busy} aria-describedby="password-guide" />
                <IconButton aria-label={t(visible ? "setup.hide" : "setup.show")} variant="subtle" disabled={busy}
                  onClick={() => setVisible(!visible)}>{visible ? <EyeOff /> : <Eye />}</IconButton>
              </div>
            </div>
            <label className="ui-field"><span className="ui-field__label">{t("auth.confirmPassword")}</span>
              <input className="ui-input" type="password" name="confirmPassword" required autoComplete="new-password" maxLength={1024} disabled={busy} />
            </label>
            <div id="password-guide" className="setup-checks" aria-live="polite">
              {(["length", "letters", "digit", "symbol"] as const).map(rule =>
                <span key={rule} data-ok={checks[rule]}><span className="sr-status">{t(checks[rule] ? "setup.met" : "setup.pending")} </span><Check aria-hidden="true" />{t(`setup.rule.${rule}`)}</span>)}
              {checks.match && <span data-ok="true"><Check aria-hidden="true" />{t("setup.match")}</span>}
            </div>
          </>}
          {problem && <p role="alert" className="message error auth-error">{problem}</p>}
          {!editingZone && <div className="setup-actions">
            {step > 0 && <Button variant="secondary" disabled={busy} onClick={() => move(step - 1)}><ArrowLeft aria-hidden="true" />{t("setup.back")}</Button>}
            <Button type="submit" variant="primary" loading={busy} loadingLabel={t("auth.submittingSetup")}>
              {last ? <><LockKeyhole aria-hidden="true" />{t("auth.submitSetup")}</> :
                <><span>{t(step === 1 && !account && !opening ? "setup.skip" : "setup.next")}</span><ArrowRight aria-hidden="true" /></>}
            </Button>
          </div>}
        </form>
      </section>
    </div>
  </main>;
}
