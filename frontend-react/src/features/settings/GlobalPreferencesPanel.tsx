import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useEffect, useId, useState, type MouseEvent} from "react";
import {CircleCheck, Eye, EyeOff, Languages, Moon, Sun} from "lucide-react";
import {Button, TextButton} from "../../ui/controls/Button";
import type {AppPreferences, AppPreferencesWriteResult} from "../../shared/lib/appPreferences";
import {useI18n} from "../../shared/i18n/catalog";
import {LanguageSelector} from "../../shared/i18n/LanguageSelector";
import {isTemporaryLocale} from "../../shared/i18n/locale";

export type GlobalPreferencesPanelProps = {
  preferences: AppPreferences;
  savedPreferences: AppPreferences;
  onChange: (preferences: AppPreferences) => AppPreferencesWriteResult | Promise<AppPreferencesWriteResult>;
};

const themes = [
  {id: "mineral", titleKey: "settings.themeMineral", descriptionKey: "settings.themeMineralDesc", Icon: Sun},
  {id: "basalt", titleKey: "settings.themeBasalt", descriptionKey: "settings.themeBasaltDesc", Icon: Moon},
] as const;

export function QuickPreferences({preferences, savedPreferences, onChange, active}: GlobalPreferencesPanelProps & {active: boolean}) {
  const {t, locale, setLocale} = useI18n();
  const [saving, save] = useAsyncAction();
  const [feedback, setFeedback] = useState<"saved" | "temporary" | "failed">();
  useEffect(() => {
    if (!active) setFeedback(undefined);
  }, [active]);
  const noticeId = useId();
  const privacyPending = preferences.privacyMode !== savedPreferences.privacyMode;
  const themePending = preferences.theme !== savedPreferences.theme;
  const languagePending = isTemporaryLocale(locale);
  const pending = [
    privacyPending && t(preferences.privacyMode ? "settings.hiddenTemporary" : "settings.visibleTemporary"),
    themePending ? t(languagePending ? "settings.themeLanguageTemporary" : "settings.themeTemporary")
      : languagePending && t("settings.languageTemporary"),
  ].filter(Boolean).join(" ");
  const control = (change: Partial<AppPreferences> | "retry") => ({
    "aria-disabled": saving || undefined,
    "aria-busy": saving || undefined,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      const source = event.currentTarget;
      source.focus({preventScroll: true});
      const retry = change === "retry";
      const target = retry ? source.closest("section")?.querySelector<HTMLButtonElement>(privacyPending ? '[role="switch"]'
        : themePending ? '.settings-theme[aria-pressed="true"]' : '.settings-language [aria-pressed="true"]') : null;
      void save(async () => {
        setFeedback(undefined);
        try {
          // A retry writes the current values, never toggling the switch a second time.
          const languageSaved = !retry || !languagePending || setLocale(locale);
          const savePreferences = !retry || themePending || privacyPending;
          const saved = !savePreferences || (await onChange(retry ? preferences : {...preferences, ...change})).persisted;
          setFeedback(saved && languageSaved ? "saved" : "temporary");
          if (target && saved && languageSaved && (document.activeElement === source || document.activeElement === document.body)) {
            target.focus({preventScroll: true});
          }
        } catch {
          setFeedback("failed");
        }
      });
    },
  });
  const error = feedback === "failed";
  const announce = error || feedback === "temporary";
  const message = error ? t("settings.prefsFailed") + " " + pending : pending || (feedback === "saved" && t("settings.prefsSaved"));
  const PrivacyIcon = preferences.privacyMode ? EyeOff : Eye;
  return <section className="settings-appearance">
    <h2 className="settings-compact-title">{t("settings.appearance")}</h2>
    <hgroup className="settings-wide-heading">
      <h2>{t("settings.appearancePrivacy")}</h2>
      <p>{t("settings.localChanges")}</p>
    </hgroup>
    <div className="settings-themes" role="group" aria-label={t("settings.themeLabel")}>
      {themes.map(({id, titleKey, descriptionKey, Icon}) => {
        const selected = preferences.theme === id;
        const Indicator = selected ? CircleCheck : Icon;
        return <Button key={id} className="settings-theme" aria-pressed={selected} aria-describedby={selected && themePending ? noticeId : undefined}
          {...control({theme: id})}>
          <span className="settings-theme-sample" data-theme={id} aria-hidden="true"><i /><i /></span>
          <span>{t(titleKey)}{" "}<small>{t(descriptionKey)}</small></span>
          <Indicator aria-hidden="true" />
        </Button>;
      })}
    </div>
    <div className="settings-options">
      <div className="settings-language">
        <Languages aria-hidden="true" />
        <strong>{t("language.label")}</strong>
        <LanguageSelector describedBy={languagePending ? noticeId : undefined} onChange={(persisted) => setFeedback(persisted ? "saved" : "temporary")} />
      </div>
      <Button className="settings-index-link" role="switch" aria-checked={preferences.privacyMode} aria-describedby={privacyPending ? noticeId : undefined}
        {...control({privacyMode: !preferences.privacyMode})}>
        <PrivacyIcon aria-hidden="true" />{t("common.hideAmounts")}
        <span className="settings-toggle" aria-hidden="true" />
      </Button>
    </div>
    {message && <div className={`settings-preferences-feedback${pending || error ? " is-error" : ""}`}>
      <span id={noticeId} role={announce ? "alert" : pending ? undefined : "status"}>{message}</span>
      {pending && <TextButton aria-describedby={noticeId} {...control("retry")}>{t("common.retry")}</TextButton>}
    </div>}
  </section>;
}
