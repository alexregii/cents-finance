import {AnimatePresence, motion, useReducedMotion} from "motion/react";
import type {ReactNode} from "react";
import {Check, ChevronRight, Eye, EyeOff, LogOut, RefreshCw, X} from "lucide-react";
import {updateButtonProps, type PwaUpdate} from "./updateButton";
import {motionEase} from "../../shared/lib/motion";
import {IconButton} from "../../ui/controls/Button";
import type {AppNavigationState} from "../contracts";
import type {MoreSheetState} from "../hooks/useMoreSheet";
import {addMovementAction, secondarySections, sectionButtonProps} from "../sections";
import {useI18n} from "../../shared/i18n/catalog";

export function MoreSheet({more, pwaUpdate, navigation, sectionAction, privacyMode, togglePrivacyMode, onLogout}: {
  more: MoreSheetState;
  pwaUpdate: PwaUpdate;
  navigation: AppNavigationState;
  sectionAction: ReactNode;
  privacyMode: boolean;
  togglePrivacyMode: () => void;
  onLogout: () => void;
}) {
  const {t} = useI18n();
  const {open, close, sheetRef} = more;
  const privacyLabel = t(privacyMode ? "common.showAmounts" : "common.hideAmounts");
  const reduceMotion = useReducedMotion();
  const variants = reduceMotion ? undefined : {
    closed: {opacity: 0, y: 6},
    open: {opacity: 1, y: 0, transition: {duration: 0.16, ease: motionEase}},
  };
  return (
    <>
      <AnimatePresence>
        {open ? (
          <motion.div
            className="sheet-backdrop open"
            aria-hidden="true"
            onClick={close}
            initial={{opacity: 0}}
            animate={{opacity: 1}}
            exit={{opacity: 0}}
            transition={{duration: reduceMotion ? 0 : 0.16}}
          />
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {open ? (
          <motion.aside
            ref={sheetRef}
            id="more-sheet"
            className="more-sheet open"
            role="dialog"
            aria-modal="true"
            aria-label={t("nav.moreSections")}
            initial={reduceMotion ? {opacity: 1} : {y: "106%", opacity: 0.98}}
            animate={reduceMotion ? {opacity: 1} : {y: 0, opacity: 1}}
            exit={reduceMotion ? {opacity: 0} : {y: "106%", opacity: 0.98}}
            transition={reduceMotion ? {duration: 0} : {type: "spring", stiffness: 520, damping: 42, mass: 0.8}}
          >
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-header">
              <strong>{t("common.more")}</strong>
              <IconButton autoFocus variant="subtle" aria-label={t("common.close")} title={t("common.close")} onClick={close}>
                <X aria-hidden="true" />
              </IconButton>
            </div>
            <motion.div
              className="sheet-nav"
              tabIndex={-1}
              onFocus={event => {
                if (event.target.matches("button:focus-visible, [data-input-modality='keyboard'] button")) {
                  event.target.scrollIntoView?.({block: "nearest", behavior: "instant"});
                }
              }}
              initial={reduceMotion ? false : "closed"}
              animate="open"
              variants={{
                open: {transition: {staggerChildren: 0.025, delayChildren: 0.04}},
                closed: {},
              }}
            >
              <motion.button type="button" className="sheet-new-movement" onClick={navigation.openNewMovement} variants={variants}>
                <addMovementAction.Icon aria-hidden="true" />
                <span>{addMovementAction.label}</span>
              </motion.button>
              {sectionAction}
              {secondarySections.map(({id, label, Icon}) => (
                <motion.button
                  key={id}
                  type="button"
                  {...sectionButtonProps(navigation, id)}
                  variants={variants}
                >
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                  {id === navigation.activeTab ? <Check aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                </motion.button>
              ))}
              <motion.button className="sheet-privacy" type="button" aria-pressed={privacyMode} onClick={() => {close(); togglePrivacyMode();}} variants={variants}>
                {privacyMode ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
                <span>{privacyLabel}</span>
              </motion.button>
              {pwaUpdate.updateAvailable && <motion.button className="sheet-update" type="button" {...updateButtonProps(pwaUpdate)} variants={variants}>
                <RefreshCw aria-hidden="true" className={pwaUpdate.applying ? "spin" : undefined} />
                <span>{t(pwaUpdate.applying ? "common.updatingApp" : "common.updateApp")}
                  {pwaUpdate.hasDirtyForm && <small className="pwa-update-hint">{t(pwaUpdate.hint)}</small>}
                </span>
              </motion.button>}
              <motion.button className="sheet-logout" type="button" onClick={() => {close(); onLogout();}} variants={variants}>
                <LogOut aria-hidden="true" />
                <span>{t("common.logout")}</span>
              </motion.button>
            </motion.div>
          </motion.aside>
        ) : null}
      </AnimatePresence>
    </>
  );
}
