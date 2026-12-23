import {useAsyncAction} from "../../shared/hooks/useAsyncAction";
import {useState, type MouseEvent} from "react";
import {CircleCheck, Eye, EyeOff, Languages, Moon, Sun} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import type {AppPreferences, AppPreferencesWriteResult} from "../../shared/lib/appPreferences";
import {useI18n} from "../../shared/i18n/catalog";
import {LanguageSelector} from "../../shared/i18n/LanguageSelector";

export type GlobalPreferencesPanelProps = {
  preferences: AppPreferences;
  onChange: (preferences: AppPreferences) => AppPreferencesWriteResult | Promise<AppPreferencesWriteResult>;
};

export function usePreferenceControls(props?: GlobalPreferencesPanelProps) {
  const {t} = useI18n();
  const [saving, save] = useAsyncAction();
  const [feedback, setFeedback] = useState<"saved" | "temporary" | "failed">();
  if (!props) return;
  const {preferences, onChange} = props;
  const error = feedback !== "saved";
  const control = <K extends keyof AppPreferences>(key: K, value: AppPreferences[K]) => ({
    "aria-disabled": saving || undefined,
    "aria-busy": saving || undefined,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      event.currentTarget.focus({preventScroll: true});
      void save(async () => {
        setFeedback(undefined);
        try {
          const result = await onChange({...preferences, [key]: value});
          setFeedback(result.persisted ? "saved" : "temporary");
        } catch {
          setFeedback("failed");
        }
      });
    },
  });
  const feedbackKey = feedback === "saved" ? "settings.prefsSaved" : feedback === "temporary" ? "settings.prefsTemporary" : "settings.prefsFailed";
  const notice = feedback && <p className={`settings-preferences-feedback${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>{t(feedbackKey)}</p>;
  return {preferences, control, notice, setFeedback};
}

type Controls = NonNullable<ReturnType<typeof usePreferenceControls>>;

const themes = [
  {id: "mineral", titleKey: "settings.themeMineral", descriptionKey: "settings.themeMineralDesc", Icon: Sun},
  {id: "basalt", titleKey: "settings.themeBasalt", descriptionKey: "settings.themeBasaltDesc", Icon: Moon},
] as const;

export function QuickPreferences({preferences, control, notice, setFeedback}: Controls) {
  const {t} = useI18n();
  const PrivacyIcon = preferences.privacyMode ? EyeOff : Eye;
  return <section className="settings-appearance">
    <h2>{t("settings.appearance")}</h2>
    <div className="settings-themes" role="group" aria-label={t("settings.themeLabel")}>
      {themes.map(({id, titleKey, descriptionKey, Icon}) => {
        const selected = preferences.theme === id;
        const Indicator = selected ? CircleCheck : Icon;
        return <Button key={id} className="settings-theme" aria-pressed={selected} {...control("theme", id)}>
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
        <LanguageSelector onChange={(persisted) => setFeedback(persisted ? "saved" : "temporary")} />
      </div>
      <Button className="settings-index-link" role="switch" aria-checked={preferences.privacyMode} {...control("privacyMode", !preferences.privacyMode)}>
        <PrivacyIcon aria-hidden="true" />{t("common.hideAmounts")}
        <span className="settings-toggle" aria-hidden="true" />
      </Button>
    </div>
    {notice}
  </section>;
}
