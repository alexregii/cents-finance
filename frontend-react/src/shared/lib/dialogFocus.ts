// A retained screen can lose its dialog after navigation has already placed focus.
export function currentDialogReturnTarget() {
  const target = document.activeElement;
  return target instanceof HTMLElement && target !== document.body ? target : null;
}
