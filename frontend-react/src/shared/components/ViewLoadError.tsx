import {CircleAlert} from "lucide-react";
import {Button} from "../../ui/controls/Button";
import {PageHeader} from "../../ui/layout/PageHeader";
import {useI18n} from "../i18n/catalog";

export function ViewLoadError({title, message, onRetry, partial}: {
  title?: string;
  message: string;
  onRetry: () => void;
  partial?: boolean;
}) {
  const {t} = useI18n();
  const notice = <div className="message load-error-panel">
    <div role="alert">
      <CircleAlert aria-hidden="true" />
      <span>{message || t("shared.sectionLoadError")}</span>
    </div>
    <Button variant={partial ? "secondary" : "primary"} onClick={onRetry}>{t("common.retry")}</Button>
  </div>;
  return title ? <div className="view-stack"><PageHeader title={title} />{notice}</div> : notice;
}
