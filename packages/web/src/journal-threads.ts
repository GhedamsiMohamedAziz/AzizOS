/**
 * Thread summaries, details, timeline and search over an agent's journal
 * moved to `@aziz/fleet` (`journal-threads.ts`, ADR-0019 §2, plan M2 c).
 * Re-exported here so every dashboard module, the type mirror and the public
 * entry keep their path.
 */

export {
  TIMELINE_MARKER_TYPES,
  buildThreadDetail,
  buildThreadSummaries,
  buildTimeline,
  exportThreadNdjson,
  journalFilesInOrder,
  readAllJournalLines,
  readJournalBounded,
  searchJournalLines,
  selectThreadLines,
  type BoundedJournalRead,
  type JournalPaths,
  type JournalSearchHit,
  type ThreadApprovalCounts,
  type ThreadDetail,
  type ThreadDetailEvent,
  type ThreadIteration,
  type ThreadKind,
  type ThreadOutcome,
  type ThreadSummary,
  type TimelineEvent,
} from '@aziz/fleet';
