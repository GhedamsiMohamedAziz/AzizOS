/**
 * `@aziz/company` — the company OS engine (phase 3, lot B).
 *
 * Goals -> projects -> tasks with full ancestry, org chart, budgets and
 * spend ledger, and the versioned `agent.yaml` history. Every mutation is
 * access-controlled and journaled.
 */

export {
  Company,
  CompanyAccessError,
  CompanyConflictError,
  CompanyValidationError,
  type Actor,
  type Budget,
  type CompanyOptions,
  type Goal,
  type GoalStatus,
  type Member,
  type Project,
  type RemainingBudget,
  type Revision,
  type RevisionMeta,
  type SpendRow,
  type Task,
  type TaskAncestry,
  type TaskDependency,
  type TaskNote,
  type TaskStatus,
} from './company.js';
