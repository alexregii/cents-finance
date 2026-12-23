import {ChevronRight} from "lucide-react";
import type {Category} from "../../shared/model/categories";
import {useNamedAction} from "../../shared/hooks/useAsyncAction";
import {useState} from "react";
import {useI18n} from "../../shared/i18n/catalog";
import {CatalogFeedback, countLabel, type Feedback} from "./CatalogFeedback";
import {Button} from "../../ui/controls/Button";
import {settingsApi as api} from "./api";

export function CatalogMaintenancePanel({reduceMotion, onLocate, categories: catalog}: {
  reduceMotion: boolean;
  onLocate?: (id: number) => void;
  categories: Category[];
}) {
  const {t} = useI18n();
  const [pending, execute] = useNamedAction<"duplicates" | "unused" | null>(null);
  const [result, setResult] = useState<{catalog: Category[]; feedback: Feedback; groups?: Category[][]}>();
  const current = catalog === result?.catalog ? result : null;

  const run = (action: "duplicates" | "unused", trigger: HTMLButtonElement) => execute(action, async () => {
    trigger.focus({preventScroll: true});
    setResult(undefined);
    try {
      if (action === "duplicates") {
        const {groups} = await api.categoryDuplicates();
        const label = countLabel(groups.length, t("settings.cat.maint.dupGroupOne"), t("settings.cat.maint.dupGroupMany"));
        setResult({catalog, groups, feedback: {kind: "status", message: label + "."}});
      } else {
        const {categories} = await api.categoryUnused();
        setResult({catalog, groups: categories.length ? [categories] : [],
          feedback: {kind: "status", message: t(categories.length === 1 ? "settings.cat.maint.unusedOne" : "settings.cat.maint.unusedMany", {count: categories.length})}});
      }
    } catch {
      setResult({catalog, feedback: {kind: "error", message: t(action === "duplicates" ? "settings.cat.maint.errDup" : "settings.cat.maint.errUnused")}});
    }
  });

  return (
    <aside className="catalog-maintenance">
      <div className="catalog-maintenance-head">
        <div className="catalog-maintenance-copy">
          <h3>{t("settings.cat.maint.title")}</h3>
          <p>{t("settings.cat.maint.desc")}</p>
        </div>
        <div className="catalog-maintenance-actions">
          <Button variant="secondary" aria-disabled={pending !== null || undefined} aria-busy={pending === "duplicates" || undefined} onClick={(event) => void run("duplicates", event.currentTarget)}>
            {t(pending === "duplicates" ? "settings.cat.maint.detecting" : "settings.cat.maint.detect")}
          </Button>
          <Button variant="secondary" aria-disabled={pending !== null || undefined} aria-busy={pending === "unused" || undefined} onClick={(event) => void run("unused", event.currentTarget)}>
            {t(pending === "unused" ? "settings.cat.maint.checking" : "settings.cat.maint.checkUnused")}
          </Button>
        </div>
      </div>
      <CatalogFeedback className="catalog-maintenance-feedback" feedback={current?.feedback ?? null} reduceMotion={reduceMotion} />
      {current?.groups?.map((group) => (
        <div className="catalog-findings" key={group[0].id}>
          {group.map((item) => {
            const description = <span><strong>{item.display_name}</strong>
              <small>{t(item.kind === "expense" ? "settings.cat.expense" : "settings.cat.income")} · #{item.id}
                {item.merged_into ? t("settings.cat.maint.merged") : !item.active && t("settings.cat.maint.inactive")}
                {item.transaction_count !== undefined && ` · ${countLabel(item.transaction_count, t("settings.cat.movementOne"), t("settings.cat.movementMany"))}`}
              </small></span>;
            return onLocate ? <Button key={item.id} onClick={() => onLocate(item.id)}>
              {description}<ChevronRight aria-hidden="true" />
            </Button> : <div key={item.id}>{description}</div>;
          })}
        </div>
      ))}
    </aside>
  );
}
