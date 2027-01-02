import {useLayoutEffect, useRef} from "react";
import {motion, useReducedMotion} from "motion/react";
import {motionEase} from "../../shared/lib/motion";
import type {AppNavigationState} from "../contracts";
import type {MoreSheetState} from "../hooks/useMoreSheet";
import {MoreIcon} from "../navigationIcons";
import {primarySections, sectionById} from "../sections";
import {NavigationItem} from "./NavigationItem";
import {useI18n} from "../../shared/i18n/catalog";

export function MobileNavigation({navigation, more, pendingReviews, updateAvailable}: {
  updateAvailable: boolean;
  navigation: AppNavigationState;
  more: MoreSheetState;
  pendingReviews: number;
}) {
  const {t} = useI18n();
  const reduced = useReducedMotion();
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = nav.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    // Two rows can be taller than the usual 3.5rem. Reserve the actual height
    // for scrolling, notices and actions, including the device's safe area.
    const root = document.documentElement.style;
    const clear = () => {root.removeProperty("--bottom-nav-measured");};
    const reserve = () => {
      const height = bar.getBoundingClientRect().height;
      if (height) root.setProperty("--bottom-nav-measured", `${height}px`);
      else clear();
    };
    const observer = new ResizeObserver(reserve);
    observer.observe(bar, {box: "border-box"});
    reserve();
    return () => {observer.disconnect(); clear();};
  }, []);
  const section = sectionById(navigation.activeTab);
  const secondary = section.navigationGroup === "secondary";
  const indicator = <motion.span aria-hidden="true" className="nav-indicator"
    layoutId={reduced ? undefined : "mobile-current-section"}
    transition={{duration: 0.24, ease: motionEase}} />;
  return (
    // Measure the fixed bar in viewport coordinates when a tab restores its scroll position.
    <motion.nav ref={nav} layoutRoot layoutScroll className="bottom-nav" aria-label={t("nav.primaryNav")}>
      {primarySections.map((section) => (
        <NavigationItem key={section.id} section={section} navigation={navigation} pendingReviews={pendingReviews}
          indicator={navigation.activeTab === section.id ? indicator : undefined} />
      ))}
      <button ref={more.triggerRef} type="button" className={secondary ? "active" : ""}
        data-update-available={updateAvailable || undefined}
        aria-describedby={[secondary && "more-section", updateAvailable && "pwa-update-status"].filter(Boolean).join(" ") || undefined}
        aria-expanded={more.open} aria-haspopup="dialog" aria-controls={more.open ? "more-sheet" : undefined}
        onClick={more.toggle}>
        {secondary && indicator}
        <span className="nav-symbol"><MoreIcon /></span>
        <span className="nav-label">{t("common.more")}</span>
      </button>
      {secondary && <span hidden id="more-section">{t("nav.currentSection", {label: section.label})}</span>}
    </motion.nav>
  );
}
