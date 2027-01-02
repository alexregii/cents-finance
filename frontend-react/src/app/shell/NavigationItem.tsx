import type {ReactNode} from "react";
import type {AppNavigationState, SectionDefinition} from "../contracts";
import {sectionButtonProps} from "../sections";
import {t} from "../../shared/i18n/catalog";

export function NavigationItem({section, navigation, pendingReviews, collapsed, indicator}: {
  section: SectionDefinition;
  navigation: AppNavigationState;
  pendingReviews?: number;
  collapsed?: boolean;
  indicator?: ReactNode;
}) {
  const {id, label, Icon} = section;
  const count = id === "review" && navigation.activeTab !== id ? pendingReviews : 0;
  const pending = count ? t(count === 1 ? "nav.pendingOne" : "nav.pendingMany", {count}) : undefined;
  return <button type="button" aria-label={label} aria-description={pending} data-tooltip={collapsed ? label : undefined}
    {...sectionButtonProps(navigation, id)}>
    {indicator}
    <span className="nav-symbol"><Icon aria-hidden="true" /></span>
    <span className="nav-label">{label}</span>
    {count ? <span className="nav-count" aria-hidden="true" data-capped={count > 99 || undefined}>{count > 99 ? "99+" : count}</span> : null}
  </button>;
}
