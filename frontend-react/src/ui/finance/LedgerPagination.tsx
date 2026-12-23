import {useLayoutEffect, useRef, type KeyboardEvent} from "react";
import {AnimatedNumber} from "./AnimatedNumber";
import {uiText, useUiLocale} from "../foundations/locale";

export type LedgerPaginationItem = number | "ellipsis";

export function getLedgerPaginationItems(numPages: number, page: number): LedgerPaginationItem[] {
  const last = Math.max(1, Math.floor(numPages));
  if (last <= 7) return Array.from({length: last}, (_, index) => index + 1);
  const current = Math.floor(page);
  if (current <= 3) return [1, 2, 3, "ellipsis", last];
  if (current >= last - 2) return [1, "ellipsis", last - 2, last - 1, last];
  // Show the missing number instead of an ellipsis when only one page is skipped.
  return [
    1, current === 4 ? 2 : "ellipsis",
    current - 1, current, current + 1,
    current === last - 3 ? last - 1 : "ellipsis", last,
  ];
}

type LedgerPaginationProps = {
  page: number;
  numPages: number;
  itemFrom: number;
  itemTo: number;
  totalItems: number;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onPageChange: (page: number) => void;
};

export function LedgerPagination(props: LedgerPaginationProps) {
  const locale = useUiLocale();
  const {page, numPages, itemFrom, itemTo, totalItems} = props;
  const {hasPrevious, hasNext, onPrevious, onNext, onPageChange} = props;
  const nav = useRef<HTMLElement>(null);
  const requestedPage = useRef<{page: number; top?: number} | null>(null);
  const items = getLedgerPaginationItems(numPages, page);
  const noun = locale === "en" ? (totalItems === 1 ? "transaction" : "transactions") : (totalItems === 1 ? "movimiento" : "movimientos");
  const ofWord = uiText(" de ", " of ", locale);

  function focusCurrentPage() {
    nav.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus({preventScroll: true});
  }

  // Loading can disable the shortcuts before the requested page arrives.
  useLayoutEffect(() => {
    const requested = requestedPage.current;
    if (requested?.page === page) {
      focusCurrentPage();
      // Replacing every row can briefly shrink the page in WebKit. Keep the
      // keyboard controls at the same position while the reader is using them.
      if (requested.top != null && nav.current?.contains(document.activeElement)) {
        const shift = nav.current.getBoundingClientRect().top - requested.top;
        if (Math.abs(shift) > 1) window.scrollBy({top: shift, behavior: "instant"});
      }
    }
    requestedPage.current = null;
  }, [page, numPages]);

  useLayoutEffect(() => {
    const active = document.activeElement;
    if (nav.current?.contains(active) && active?.matches("button:disabled")) focusCurrentPage();
  }, [hasNext, hasPrevious]);

  function changePage(target: number, navigate = () => onPageChange(target)) {
    requestedPage.current = {page: target, top: nav.current?.getBoundingClientRect().top};
    navigate();
  }

  const handleShortcut = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "PageUp" && hasPrevious) changePage(page - 1, onPrevious);
    else if (event.key === "PageDown" && hasNext) changePage(page + 1, onNext);
    else if (event.key === "Home" && page > 1) changePage(1);
    else if (event.key === "End" && page < numPages) changePage(numPages);
    else return;
    event.preventDefault();
  };

  return (
    <nav
      ref={nav}
      className="ui-ledger-pagination"
      aria-label={uiText("Páginas de movimientos", "Transaction pages", locale)}
      onKeyDown={handleShortcut}
      onBlur={({currentTarget, relatedTarget}) => {
        if (relatedTarget && !currentTarget.contains(relatedTarget)) requestedPage.current = null;
      }}
    >
      {/* Announce one stable range. The animation exposes every rolling digit while it runs. */}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {itemFrom}–{itemTo}{ofWord}{totalItems} {noun}
      </span>
      <span className="ui-ledger-pagination__status" aria-hidden="true">
        <AnimatedNumber decorative value={itemFrom} />–<AnimatedNumber decorative value={itemTo} />
        {ofWord}<AnimatedNumber decorative value={totalItems} /> {noun}
      </span>
      <div className={`ui-ledger-pagination__controls${items.includes("ellipsis") ? " has-ellipsis" : ""}`}>
        <button
          className="ui-ledger-pagination__nav-button ui-ledger-pagination__nav-button--previous"
          type="button"
          aria-label={uiText("Página anterior", "Previous page", locale)}
          title={uiText("Re Pág: anterior · Inicio: primera", "Page Up: previous · Home: first", locale)}
          aria-keyshortcuts="PageUp Home"
          disabled={!hasPrevious}
          onClick={() => changePage(page - 1, onPrevious)}
        >
          <span className="ui-ledger-pagination__nav-label">{uiText("Anterior", "Previous", locale)}</span>
        </button>
        <ol className="ui-ledger-pagination__pages" aria-label={uiText("Números de página", "Page numbers", locale)}>
          {items.map((item, index) => item === "ellipsis"
            ? <li key={`ellipsis-${index}`} className="ui-ledger-pagination__ellipsis" aria-hidden="true">…</li>
            : <li key={item}><button
              className="ui-ledger-pagination__page-button"
              data-neighbor={item !== 1 && item !== numPages && item !== page ? "true" : undefined}
              type="button"
              aria-label={uiText(`Ir a página ${item}`, `Go to page ${item}`, locale)}
              aria-current={item === page ? "page" : undefined}
              onClick={() => changePage(item)}
            >{item}</button></li>)}
        </ol>
        <button
          className="ui-ledger-pagination__nav-button ui-ledger-pagination__nav-button--next"
          type="button"
          aria-label={uiText("Página siguiente", "Next page", locale)}
          title={uiText("Av Pág: siguiente · Fin: última", "Page Down: next · End: last", locale)}
          aria-keyshortcuts="PageDown End"
          disabled={!hasNext}
          onClick={() => changePage(page + 1, onNext)}
        >
          <span className="ui-ledger-pagination__nav-label">{uiText("Siguiente", "Next", locale)}</span>
        </button>
      </div>
    </nav>
  );
}
