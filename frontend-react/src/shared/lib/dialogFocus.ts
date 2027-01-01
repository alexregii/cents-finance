export function hasOpenDialog() {
  return Boolean(document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]'));
}

// A retained screen can lose its dialog after navigation has already placed focus.
export function currentDialogReturnTarget() {
  const target = document.activeElement;
  return target instanceof HTMLElement && target !== document.body ? target : null;
}
