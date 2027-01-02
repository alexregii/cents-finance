import {memo, useId} from "react";
import {motion, useReducedMotion} from "motion/react";
import {ChevronRight, CreditCard, Pencil, PiggyBank, Trash2} from "lucide-react";
import {MoneyAmount} from "../../ui/finance/MoneyAmount";
import type {Account} from "../../shared/model/accounts";
import {Button} from "../../ui/controls/Button";
import {OverflowMenu, OverflowMenuItem} from "../../ui/controls/OverflowMenu";
import {motionEase} from "../../shared/lib/motion";
import {useI18n} from "../../shared/i18n/catalog";

export const AccountCard = memo(function AccountCard({account, privateAmounts = false, newlyCreated = false, onOpenDetail, onEdit, onDelete, onEntryComplete}: {
  account: Account;
  privateAmounts?: boolean;
  newlyCreated?: boolean;
  onOpenDetail: (id: number) => void;
  onEdit: (account: Account) => void;
  onDelete: (account: Account) => void;
  onEntryComplete: () => void;
}) {
  const {t} = useI18n();
  const reduceMotion = useReducedMotion() !== false;
  const detailId = useId();
  const inactive = !account.active;
  const Icon = account.kind === "savings" ? PiggyBank : CreditCard;
  const count = account.transaction_count;
  const bankLink = account.bank_link;
  const accountSource = !bankLink ? t("accounts.manual") : bankLink.display_name === account.name ? t("accounts.linked") : t("accounts.linkedTo", {name: bankLink.display_name});
  const transition = reduceMotion ? {duration: 0} : {duration: 0.18, ease: motionEase};
  return <motion.div
    className="account-card-layout"
    layout="position"
    layoutDependency={account}
    transition={transition}
    initial={newlyCreated && !reduceMotion ? {opacity: 0, y: -2} : false}
    animate={{opacity: 1, y: 0}}
    onAnimationComplete={() => {if (newlyCreated) onEntryComplete();}}
  >
    <div className={`account-card${inactive ? " inactive-account" : ""}`}>
      <Button className="account-card-detail" data-account-id={account.id} data-kind={account.kind} aria-label={t("accounts.openDetail", {name: account.name})} aria-describedby={`${detailId}-info ${detailId}-balance`} onClick={() => onOpenDetail(account.id)}>
        <span className="account-cover-shape" aria-hidden="true"><i /><i /><i /></span>
        <span className="account-card-identity">
          <strong><Icon aria-hidden="true" />{account.name}<ChevronRight aria-hidden="true" /></strong>
          <small id={`${detailId}-info`}>
            <i style={{backgroundColor: account.color}} aria-hidden="true" />
            <span>
              {count != null && <>{t(count === 1 ? "accounts.movementOne" : "accounts.movementMany", {count})}</>}
              <span className={count == null ? undefined : "sr-only"}>{account.kind === "checking" ? t("accounts.checking") : account.kind === "savings" ? t("accounts.savings") : account.kind_display} · {accountSource}</span>
              {bankLink && inactive && ` · ${t("accounts.syncPausedShort")}`}
            </span>
          </small>
        </span>
        <b id={`${detailId}-balance`}><MoneyAmount value={account.balance} animated={false} separateDecimals tone="inherit" privateAmounts={privateAmounts} label={t("accounts.balanceOf", {name: account.name})} /></b>
      </Button>
      <OverflowMenu label={t("accounts.actionsOf", {name: account.name})} placement="top">
        <OverflowMenuItem onClick={() => onEdit(account)}><Pencil aria-hidden="true" />{t("common.edit")}</OverflowMenuItem>
        <OverflowMenuItem className="ui-overflow-menu__item--danger" onClick={() => onDelete(account)}><Trash2 aria-hidden="true" />{t("common.delete")}</OverflowMenuItem>
      </OverflowMenu>
    </div>
  </motion.div>;
});
