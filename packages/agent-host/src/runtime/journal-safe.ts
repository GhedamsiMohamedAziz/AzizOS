/**
 * What may enter the audit journal from a tool call or an outbound message
 * (ADR-0019 §3, extracted from `AgentRuntime`): names, key names and sizes --
 * never values. Tool inputs and results routinely carry file contents,
 * command lines and credentials, and the journal must never become a secret
 * sink.
 */

/** Longest outbound text kept verbatim in the journal. */
export const MAX_JOURNALED_TEXT = 500;

/**
 * Bound a journaled text to {@link MAX_JOURNALED_TEXT} characters, marking it
 * when it was cut. Callers journal the untruncated `length` alongside.
 */
export function truncateForJournal(text: string): string {
  return text.length <= MAX_JOURNALED_TEXT ? text : `${text.slice(0, MAX_JOURNALED_TEXT)}…`;
}

/** Journal-safe projection of a tool input: key names and byte size, never values. */
export function safeToolInput(input: Record<string, unknown>): Record<string, unknown> {
  return { inputKeys: Object.keys(input).sort(), inputBytes: JSON.stringify(input).length };
}
