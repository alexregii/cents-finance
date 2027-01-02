import {CheckCircle2, Circle} from "lucide-react";
import {Panel, SectionHeader} from "../../../shared/components/ui";
import {t} from "../../../shared/i18n/catalog";
import {Button, TextButton} from "../../../ui/controls/Button";
import type {DashboardPanelDefinition} from "./widgetTypes";

export const dashboardActivationWidget: DashboardPanelDefinition = {
  id: "activation",
  get title() { return t("dashboard.widget.activation"); },
  region: "decision",
  hideable: true,
  reorderable: false,
  available: ({data}) => {
    const state = data.activation;
    return Boolean(state && !state.is_mature && (
      !state.has_active_account || !state.has_reviewed_movement || !state.has_savings_objective
    ));
  },
  render: ({data, onAddTransaction, onOpenAccounts, onCreateObjective, onReview, onHideActivation}) => {
    const state = data.activation;
    if (!state) return null;
    const steps = [
      {label: t("dashboard.activationStepAccount"), complete: state.has_active_account, detail: t(state.has_active_account ? "dashboard.activationStepAccountDone" : "dashboard.activationStepAccountTodo")},
      {label: t("dashboard.activationStepTx"), complete: state.has_reviewed_movement, detail: state.has_reviewed_movement
        ? t("dashboard.activationStepTxDone")
        : state.pending_review_count
          ? t(state.pending_review_count === 1 ? "dashboard.activationStepTxPendingOne" : "dashboard.activationStepTxPendingMany", {count: state.pending_review_count})
          : t("dashboard.activationStepTxTodo")},
      {label: t("dashboard.activationStepGoal"), complete: state.has_savings_objective, detail: t(state.has_savings_objective ? "dashboard.activationStepGoalDone" : "dashboard.activationStepGoalTodo")},
    ];
    const completed = steps.filter((step) => step.complete).length;
    const action = !state.has_active_account
      ? {label: t("dashboard.activationActionAccount"), detail: t("dashboard.activationActionAccountDetail"), run: onOpenAccounts}
      : !state.has_reviewed_movement && state.pending_review_count > 0
        ? {label: t("dashboard.activationActionReview"), detail: t("dashboard.activationActionReviewDetail"), run: onReview}
        : !state.has_reviewed_movement
          ? {label: t("dashboard.activationActionTx"), detail: t("dashboard.activationActionTxDetail"), run: onAddTransaction}
          : {label: t("dashboard.activationActionGoal"), detail: t("dashboard.activationActionGoalDetail"), run: onCreateObjective,
            historyFocus: "dashboard-create-goal"};
    return (
      <Panel className="dashboard-widget dashboard-activation">
        <SectionHeader title={t("dashboard.widget.activation")} detail={t("dashboard.activationDetail")} />
        <p className="dashboard-activation-progress">{t("dashboard.activationProgress", {completed})}</p>
        <div className="dashboard-activation-actions">
          <Button variant="primary" data-history-focus={action.historyFocus}
            onClick={event => {
              if (action.historyFocus) event.currentTarget.focus({preventScroll: true});
              action.run();
            }}>{action.label}</Button>
          <TextButton onClick={onHideActivation}>{t("dashboard.activationHide")}</TextButton>
        </div>
        <p className="dashboard-activation-detail">{action.detail}</p>
        <ol className="dashboard-decision-queue dashboard-activation-steps">
          {steps.map((step) => (
            <li className={`dashboard-decision-row${step.complete ? " is-complete" : ""}`} key={step.label}>
              <div><strong>{step.label}</strong><span>{step.detail}</span></div>
              {step.complete ? <CheckCircle2 aria-hidden="true" /> : <Circle aria-hidden="true" />}
            </li>
          ))}
        </ol>
      </Panel>
    );
  },
};
