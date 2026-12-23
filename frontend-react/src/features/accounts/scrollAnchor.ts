export function captureAnchor(element: HTMLElement) {
  const top = element.getBoundingClientRect().top;
  return () => {
    if (!element.isConnected) return;
    const offset = element.getBoundingClientRect().top - top;
    if (Math.abs(offset) > 0.5) window.scrollBy(0, offset);
  };
}
