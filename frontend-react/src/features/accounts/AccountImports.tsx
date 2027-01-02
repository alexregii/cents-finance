import {ChevronRight, FileSpreadsheet, FileUp} from "lucide-react";
import {useI18n} from "../../shared/i18n/catalog";
import {Button, IconButton} from "../../ui/controls/Button";

export function AccountImports({pendingCount = 0, hasAccounts, onOpenReview}: {
  pendingCount?: number;
  hasAccounts: boolean;
  onOpenReview: (focus: "csv-import" | "csv-review") => void;
}) {
  const {t: tr} = useI18n();
  const pending = pendingCount > 0;
  return (
    <section aria-labelledby="account-imports-title">
      <div className="accounts-section-heading">
        <h2 id="account-imports-title">{tr("accounts.importsTitle")}</h2>
        {pending && <IconButton variant="subtle" aria-label={tr("nav.importCsv")} title={tr("nav.importCsv")} onClick={() => onOpenReview("csv-import")}>
          <FileUp aria-hidden="true" />
        </IconButton>}
      </div>
      <div className="accounts-origins">
        <Button className="accounts-origin" onClick={() => onOpenReview(pending ? "csv-review" : "csv-import")}>
          <FileSpreadsheet aria-hidden="true" />
          <span>{tr("accounts.csvFiles")}{" "}<small>{pending
            ? tr(pendingCount === 1 ? "accounts.csvPendingOne" : "accounts.csvPendingMany", {count: pendingCount})
            : tr(hasAccounts ? "nav.importCsv" : "accounts.csvNeedsAccount")}</small></span>
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}
