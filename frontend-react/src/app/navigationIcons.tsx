import type {ReactNode} from "react";

function NavIcon({children}: {children: ReactNode}) {
  return <svg aria-hidden="true" className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{children}</svg>;
}

export function HomeIcon() {
  return <NavIcon>
    <path className="nav-fill" d="M3.3 10.7c0-1 .4-1.6 1.2-2.3l5.7-4.9a2.8 2.8 0 0 1 3.6 0l5.7 4.9c.8.7 1.2 1.3 1.2 2.3v7.5a2.8 2.8 0 0 1-2.8 2.8h-3.1v-5.3c0-3.7-5.6-3.7-5.6 0V21H6.1a2.8 2.8 0 0 1-2.8-2.8z"/>
  </NavIcon>;
}

export function MovementsIcon() {
  return <NavIcon>
    <path d="M3.5 15.3 2 9a3 3 0 0 1 2.3-3.6l11.2-2.6c1.7-.4 3.2.5 3.6 2.1"/>
    <rect className="nav-fill" x="4.25" y="7.5" width="17.5" height="13" rx="3.15"/>
    <path className="nav-cut" d="M4.6 11.6h16.9M8.2 16.8h4.2"/>
  </NavIcon>;
}

export function ReviewIcon() {
  return <NavIcon>
    <path className="nav-fill" d="M5.2 3.3h13.6c1.2 0 2.1.9 2.1 2.1v13c0 1.3-1 2.3-2.3 2.3H5.4a2.3 2.3 0 0 1-2.3-2.3v-13c0-1.2.9-2.1 2.1-2.1Z"/>
    <path className="nav-cut" d="m8.2 9.2 2.5 2.5 4.9-5M3.4 14.5h4.4c.8 0 1 .4 1.4 1.1.9 1.6 4.7 1.6 5.6 0 .4-.7.6-1.1 1.4-1.1h4.4"/>
  </NavIcon>;
}

export function StatisticsIcon() {
  return <NavIcon>
    <g className="nav-fill">
      <rect x="3" y="12.4" width="3.6" height="8.1" rx="1.55"/>
      <rect x="10.2" y="3.5" width="3.6" height="17" rx="1.55"/>
      <rect x="17.4" y="8.2" width="3.6" height="12.3" rx="1.55"/>
    </g>
  </NavIcon>;
}

export function MoreIcon() {
  return <NavIcon>
    <g className="nav-fill">
      <rect x="3.2" y="3.2" width="6.8" height="6.8" rx="2.1"/>
      <rect x="14" y="3.2" width="6.8" height="6.8" rx="2.1"/>
      <rect x="3.2" y="14" width="6.8" height="6.8" rx="2.1"/>
      <rect x="14" y="14" width="6.8" height="6.8" rx="2.1"/>
    </g>
  </NavIcon>;
}
