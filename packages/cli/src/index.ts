export * from './admin-actions.js';
export * from './commands/policy.js';
export * from './home.js';
export * from './identity.js';
export * from './templates.js';
export { buildProgram } from './main.js';
// The workflow engine's one-shot session. Exported so a suite outside this
// package can drive a REAL engine against a temporary `$AZIZ_HOME` -- which
// is what `packages/web`'s workflow route tests do, rather than writing rows
// into `workflows.sqlite` by hand and testing the shape of their own fixture.
export { openWorkflowSession, type WorkflowSession } from './workflows/engine.js';
// « Décrire un workflow » (lot « Prompt → Workflow »). The briefing builder and
// the fleet reader are exported so a suite outside this package can assert on
// the REAL text an agent receives, rather than on a copy of it.
export {
  buildDraftPrompt,
  chooseDraftingAgent,
  describeFleet,
  describeFleetText,
  describeWorkflowSchema,
  draftWorkflow,
  readQuotedExamples,
  unfence,
  DRAFT_OUTPUT_SCHEMA,
  DRAFT_PROMPT_MAX_BYTES,
  DRAFT_REPLY_TIMEOUT_MS,
  DRAFT_REQUEST_MAX_CHARS,
  type DraftFleetAgent,
  type DraftPromptInput,
  type DraftWorkflowParams,
  type DraftWorkflowResult,
} from './workflows/draft.js';
