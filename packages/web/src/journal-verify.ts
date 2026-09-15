/**
 * Journal parsing and HMAC-chain verification moved to `@aziz/fleet`
 * (`journal-verify.ts`, ADR-0019 §2, plan M2 c): the CLI's backup, restore
 * and `aziz journal` commands read the same files as the dashboard, and the
 * package that held the reader sat above them. Re-exported here so every
 * dashboard module, the type mirror and the public entry keep their path.
 */

export {
  parseJournalLines,
  tailJournalEvents,
  toJournalEventView,
  verifyJournalLines,
  type JournalEventView,
  type JournalLine,
  type JournalVerifyStatus,
} from '@aziz/fleet';
