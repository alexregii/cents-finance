// Some keyboards report the final composition key only as keyCode 229.
export const isComposing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;
