export const errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

// Network and parse failures carry engine-specific details. Keep explicit server messages.
export const readErrorMessage = (error: unknown, fallback: string) =>
  error instanceof TypeError || error instanceof SyntaxError ? fallback : errorMessage(error, fallback);
