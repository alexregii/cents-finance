import {useCallback, useEffect, useState} from "react";
import {formatDate} from "../../format";
import {ErrorBanner, Panel, SectionHeader} from "../../shared/components/ui";
import {useLatestRead} from "../../shared/hooks/useLatestRead";
import {useI18n} from "../../shared/i18n/catalog";
import {errorMessage} from "../../shared/lib/errors";
import {Button} from "../../ui/controls/Button";
import {applicationScope} from "./CategorySettingsModel";
import {settingsApi as api} from "./api";
import type {useRuleApplications} from "./RuleApplication";
import type {CategoryRuleApplication} from "./types";

const statusLabelKeys = {
  completed: "settings.rules.hist.completed",
  undone: "settings.rules.hist.undone",
  partial: "settings.rules.hist.partial",
} as const;
type Page = {applications: CategoryRuleApplication[]; next_offset: number | null};
type Props = {actions: ReturnType<typeof useRuleApplications>};

export function CategoryRuleApplicationHistory({actions}: Props) {
  const {t} = useI18n();
  const [{applications, next_offset}, setPage] = useState<Page>({applications: [], next_offset: 0});
  const {loading, read, error, setError} = useLatestRead(t("settings.rules.hist.loadError"), true);
  const load = useCallback((offset = 0) => read(() => api.categoryRuleApplications(offset), (page) => {
    setPage((current) => offset ? {...page, applications: [...current.applications, ...page.applications]} : page);
  }), [read]);
  useEffect(() => {void load();}, [load, actions.recent?.result.application_id]);
  useEffect(() => {
    const search = new URLSearchParams(window.location.search);
    if (search.get("focus") !== "rules" || search.get("settings_section") !== "rule-history") return;
    const history = document.getElementById("rule-application-history");
    history?.focus({preventScroll: true});
    history?.scrollIntoView?.({block: "nearest"});
  }, []);

  return <Panel className="rule-application-history" id="rule-application-history" tabIndex={-1}
    aria-label={t("settings.rules.hist.title")}>
    <SectionHeader title={t("settings.rules.hist.title")} detail={applications.length ? t("settings.rules.hist.detail") : undefined} />
    {error && <ErrorBanner message={error} />}
    {!applications.length && !loading && !error && <p className="empty-state empty-state--plain">{t("settings.rules.hist.empty")}</p>}
    {applications.length > 0 && <div className="stack-list compact-stack">
      {applications.map((application) => {
        const {id, rule_id, reversible} = application;
        const status = actions.undone[id] ?? application.status;
        const canUndo = reversible && status === "completed";
        const busy = actions.undoing === id;
        return <div className="list-card" key={id}>
          <strong>{application.rule_description}</strong>
          <span>{formatDate(application.applied_at)} · {t(statusLabelKeys[status])}</span>
          <small>{applicationScope(application)}</small>
          {rule_id ? <Button variant="secondary" aria-disabled={!canUndo || actions.undoing !== null || undefined}
            aria-busy={busy || undefined} onClick={() => {
              if (!canUndo || actions.undoing !== null) return;
              setError("");
              void actions.undo(rule_id, id).catch((reason) => setError(errorMessage(reason, t("settings.rules.hist.undoError"))));
            }}>
            {busy ? t("settings.merge.undoing") : canUndo ? t("settings.rules.undoApply") : t(statusLabelKeys[status])}
          </Button> : null}
        </div>;
      })}
    </div>}
    {next_offset !== null && (applications.length > 0 || !loading) && <Button variant="secondary" aria-disabled={loading || undefined} aria-busy={loading || undefined}
      onClick={() => {if (!loading) void load(next_offset);}}>
      {loading ? t("common.loading") : t(applications.length ? "settings.rules.hist.loadMore" : "settings.rules.hist.retry")}
    </Button>}
    {loading && !applications.length && <p role="status">{t("settings.rules.hist.loading")}</p>}
  </Panel>;
}
