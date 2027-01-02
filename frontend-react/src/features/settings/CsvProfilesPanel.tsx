import {useEffect, useRef, useState, type FormEvent} from "react";
import {motion, useReducedMotion} from "motion/react";
import {Import, Plus} from "lucide-react";
import {importsApi as api} from "../../shared/api/imports";
import {ActionSheet} from "../../ui/layout/ActionSheet";
import {ErrorBanner, SectionHeader} from "../../shared/components/ui";
import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {motionEase} from "../../shared/lib/motion";
import type {ImportPayload, ImportProfile} from "../../shared/model/imports";
import {Button} from "../../ui/controls/Button";
import {FormField, Input} from "../../ui/controls/FormField";

type CsvProfilesPanelProps = {
  imports: ImportPayload;
  visible?: boolean;
  onImport?: () => void;
  load: () => Promise<void>;
  setStatus: (message: string) => void;
};

type Field = {key: Exclude<keyof ImportProfile, "id">; labelKey: `settings.csv.field.${Exclude<keyof ImportProfile, "id">}`; initial: string; optional?: boolean; fullWidth?: boolean};
const fields: Field[] = [
  {key: "name", labelKey: "settings.csv.field.name", initial: "", fullWidth: true},
  {key: "delimiter", labelKey: "settings.csv.field.delimiter", initial: ","},
  {key: "date_format", labelKey: "settings.csv.field.date_format", initial: "%Y-%m-%d"},
  {key: "date_column", labelKey: "settings.csv.field.date_column", initial: "date"},
  {key: "description_column", labelKey: "settings.csv.field.description_column", initial: "description", fullWidth: true},
  {key: "amount_column", labelKey: "settings.csv.field.amount_column", initial: "amount"},
  {key: "category_column", labelKey: "settings.csv.field.category_column", initial: "category", optional: true},
  {key: "subcategory_column", labelKey: "settings.csv.field.subcategory_column", initial: "subcategory", optional: true},
];
const defaults = Object.fromEntries(fields.map(({key, initial}) => [key, initial]));

export function CsvProfilesPanel({imports: {profiles, default_profile_id}, load, setStatus, onImport, visible = true}: CsvProfilesPanelProps) {
  const {t} = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(defaults);
  const [saving, save] = useAsyncAction();
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{id: number; entered: boolean} | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const entry = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const valid = fields.every(({key, optional}) => optional || (key === "delimiter" ? draft[key] : draft[key].trim()));

  useEffect(() => {
    if (!visible || open || saving || !created || (!reduceMotion && !created.entered)) return;
    if (document.activeElement !== document.body && document.activeElement !== trigger.current) return;
    const target = entry.current;
    if (!target) return;
    target.focus({preventScroll: true});
    const {top, bottom} = target.getBoundingClientRect();
    const safeBottom = window.innerHeight - 80;
    const delta = top < 16 ? top - 16 : bottom > safeBottom ? bottom - safeBottom + 16 : 0;
    if (delta) window.scrollTo({top: Math.max(0, window.scrollY + delta), behavior: reduceMotion ? "auto" : "smooth"});
  }, [saving, created, reduceMotion, visible, open]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) return;
    const submitted = event.currentTarget;
    const {submitter} = event.nativeEvent as SubmitEvent;
    if (submitter instanceof HTMLButtonElement) submitter.focus({preventScroll: true});
    void save(async () => {
      setCreated(null);
      setError("");
      setStatus("");
      try {
        const {profile} = await api.createImportProfile(draft);
        setCreated({id: profile.id, entered: false});
        setDraft(defaults);
        setOpen(false);
        setStatus(t("settings.csv.created"));
        submitted.dispatchEvent(new Event("miscuentas:form-saved", {bubbles: true}));
      } catch (reason) {
        setError(errorMessage(reason, t("settings.csv.saveError")));
        return;
      }
      try {
        await load();
      } catch {
        setError(t("settings.csv.refreshError"));
      }
    });
  };

  return (
    <div className="settings-profiles settings-import-profiles">
      <SectionHeader title={t("settings.csv.title")} detail={profiles.length ? t(profiles.length === 1 ? "settings.csv.countOne" : "settings.csv.countMany", {count: profiles.length}) : t("settings.csv.emptyDetail")}
        action={<Button variant="secondary" ref={trigger} data-history-focus="csv-profiles" aria-haspopup="dialog" onClick={(event) => {
          event.currentTarget.focus({preventScroll: true});
          setCreated(null);
          setOpen(true);
        }}><Plus aria-hidden="true" />{t("settings.csv.newProfile")}</Button>} />
      {!open && error && <ErrorBanner message={error} />}
      {open && visible && <ActionSheet title={t("settings.csv.newProfileTitle")} closeLabel={t("settings.csv.closeEditor")} className="settings-editor" onClose={() => setOpen(false)}>
        <p>{t("settings.csv.useColumnsHint")}</p>
        {error && <ErrorBanner message={error} />}
        <form className="entry-form csv-profile-form" aria-busy={saving} onSubmit={submit}>
          {fields.map(({key, labelKey, fullWidth, optional}) => (
            <FormField key={key} label={t(labelKey)} fullWidth={fullWidth}>
              <Input type="text" required={!optional} disabled={saving} value={draft[key]}
                maxLength={key === "delimiter" ? 1 : undefined}
                onChange={(event) => {
                  setError("");
                  setDraft({...draft, [key]: event.currentTarget.value});
                }}
              />
            </FormField>
          ))}
          <Button variant="primary" fullWidth type="submit" disabled={!valid && !saving}
            aria-disabled={saving || !valid || undefined} aria-busy={saving || undefined}>
            <Import aria-hidden="true" /> {t(saving ? "settings.csv.saving" : "settings.csv.save")}
          </Button>
        </form>
      </ActionSheet>}
      <div className="csv-profile-list">
        {profiles.map((profile) => {
          const added = profile.id === created?.id;
          return <motion.div key={profile.id} ref={added ? entry : undefined}
            className={added ? "list-card csv-profile-entry-motion" : "list-card"}
            role={added ? "group" : undefined} aria-label={added ? t("settings.csv.profileAria", {name: profile.name}) : undefined} tabIndex={added ? -1 : undefined}
            layout={!reduceMotion} initial={added && !reduceMotion ? {height: 0, opacity: 0} : false}
            animate={{height: "auto", opacity: 1}} transition={reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase}}
            onAnimationComplete={added && !created.entered && !reduceMotion ? () => {
              setCreated((current) => current === created ? {...current, entered: true} : current);
            } : undefined}
          >
            <strong>{profile.name}{default_profile_id === profile.id && <small>{t("settings.csv.default")}</small>}</strong>
            <span>{profile.delimiter === "\t" ? t("settings.csv.sepTab") : profile.delimiter === "," ? t("settings.csv.sepComma") :
              profile.delimiter === ";" ? t("settings.csv.sepSemicolon") : t("settings.csv.sepOther", {sep: profile.delimiter})}</span>
            <small>{profile.date_column} · {profile.description_column} · {profile.amount_column}</small>
          </motion.div>;
        })}
      </div>
      {onImport && profiles.length > 0 && <Button variant="secondary" data-history-focus="csv-import" onClick={event => {
        event.currentTarget.focus({preventScroll: true});
        onImport();
      }}>
        {t("settings.csv.importInReview", {section: t("nav.review")})}
      </Button>}
    </div>
  );
}
