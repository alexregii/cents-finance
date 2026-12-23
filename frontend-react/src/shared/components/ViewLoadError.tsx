import {RefreshCw} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {PageHeader} from "../../ui/layout/PageHeader";
import {useI18n} from "../i18n/catalog";
import {ErrorBanner, Panel} from "./ui";

export function ViewLoadError({title, message, onRetry}: {title: string; message: string; onRetry: () => void}) {
  const {t} = useI18n();
  return (
    <div className="view-stack">
      <PageHeader title={title} />
      <ErrorBanner message={message} />
      <Panel className="load-error-panel">
        <p>{t("shared.sectionLoadError")}</p>
        <Button variant="primary" onClick={onRetry}>
          <RefreshCw aria-hidden="true" />
          {t("common.retry")}
        </Button>
      </Panel>
    </div>
  );
}
