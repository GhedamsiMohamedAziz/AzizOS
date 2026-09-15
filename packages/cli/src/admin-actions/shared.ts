/** What every admin-action domain shares. */

/** `error instanceof Error ? error.message : String(error)`, spelled once. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
