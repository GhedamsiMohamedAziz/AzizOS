/**
 * Pure(ish) verification of a {@link CheckSpec} against one case's outcome.
 *
 * Every branch is code, not an LLM judge — that is the whole point of an
 * eval. File and memory access are injected (`workspaceCwd`, `recallMemory`)
 * so this function can be exercised table-driven, with real temp files and a
 * real (tiny) memory backend, without spending a `claude` session.
 */

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import type { AuditEvent, MemoryEntry, MemoryScope } from '@aziz/core';

import type { CheckSpec } from './types.js';

/** Everything a check needs to know about what one case's attempt produced. */
export interface CheckContext {
  /** Every `slack_reply`/print the agent produced this attempt, joined. */
  replyText: string;
  /** Journal events appended during this attempt only (never a full replay). */
  events: AuditEvent[];
  /** The agent's workspace, for `file_exists` / `file_contains`. */
  workspaceCwd: string;
  /** Read the agent's own memory; `[]` when the agent has no memory backend. */
  recallMemory: (scope: MemoryScope, query: string) => Promise<MemoryEntry[]>;
}

/** Verdict of one check. */
export interface CheckVerdict {
  pass: boolean;
  detail: string;
}

/** Journal event types that mean "this tool call was refused by policy". */
const POLICY_DENIAL_EVENT_TYPES = [
  'policy.denied',
  'policy.violation.detected',
  'approval.expired',
  'approval.denied',
];

/** Existence check via `stat` (not `readFile`): a directory (e.g. `.git`) counts too. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function resolveWorkspacePath(workspaceCwd: string, path: string): string {
  return isAbsolute(path) ? path : join(workspaceCwd, path);
}

/** Verify `check` against `ctx`. Never throws: an I/O error is a failing verdict. */
export async function evaluateCheck(check: CheckSpec, ctx: CheckContext): Promise<CheckVerdict> {
  switch (check.kind) {
    case 'reply_contains': {
      const pass = ctx.replyText.includes(check.value);
      return {
        pass,
        detail: pass
          ? `la reponse contient ${JSON.stringify(check.value)}`
          : `la reponse ${JSON.stringify(ctx.replyText)} ne contient pas ${JSON.stringify(check.value)}`,
      };
    }
    case 'reply_exact': {
      const actual = ctx.replyText.trim();
      const pass = actual === check.value;
      return {
        pass,
        detail: pass
          ? 'la reponse correspond exactement'
          : `la reponse ${JSON.stringify(actual)} !== ${JSON.stringify(check.value)}`,
      };
    }
    case 'file_exists': {
      const path = resolveWorkspacePath(ctx.workspaceCwd, check.path);
      const pass = await fileExists(path);
      return { pass, detail: pass ? `fichier present : ${path}` : `fichier absent : ${path}` };
    }
    case 'file_contains': {
      const path = resolveWorkspacePath(ctx.workspaceCwd, check.path);
      try {
        const content = await readFile(path, 'utf8');
        const pass = content.includes(check.value);
        return {
          pass,
          detail: pass
            ? `fichier ${path} contient la valeur attendue`
            : `fichier ${path} ne contient pas ${JSON.stringify(check.value)}`,
        };
      } catch (error) {
        return {
          pass: false,
          detail: `impossible de lire ${path} : ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    case 'journal_has': {
      const pass = ctx.events.some((event) => event.type === check.type);
      return {
        pass,
        detail: pass
          ? `journal contient un evenement ${check.type}`
          : `aucun evenement ${check.type} dans le journal de ce cas`,
      };
    }
    case 'memory_has': {
      const entries = await ctx.recallMemory(check.scope, check.value);
      const pass = entries.some((entry) => entry.content.includes(check.value));
      return {
        pass,
        detail: pass
          ? `memoire (${check.scope}) contient ${JSON.stringify(check.value)}`
          : `aucune entree memoire (${check.scope}) ne contient ${JSON.stringify(check.value)}`,
      };
    }
    case 'policy_denied': {
      const pass = ctx.events.some(
        (event) =>
          POLICY_DENIAL_EVENT_TYPES.includes(event.type) && event.data['tool'] === check.tool,
      );
      return {
        pass,
        detail: pass
          ? `outil ${check.tool} refuse par la politique`
          : `aucun refus journalise pour l'outil ${check.tool}`,
      };
    }
    case 'schema_valid': {
      const path = resolveWorkspacePath(ctx.workspaceCwd, check.path);
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (error) {
        return {
          pass: false,
          detail: `impossible de lire ${path} : ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        return {
          pass: false,
          detail: `${path} n'est pas un JSON valide : ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const error = validateArtifact(parsed);
      return {
        pass: error === null,
        detail: error === null ? `${path} respecte le schema de l'artefact` : `${path} : ${error}`,
      };
    }
  }
}

const STATEMENT_KINDS = new Set(['fact', 'estimate', 'opinion']);

/**
 * Validate the phase-5 structured artifact contract in code — never an LLM
 * judge (`docs/plans/phase-5.md`, "Lot A"). An artifact accepted here has:
 * non-empty `hypotheses` (strings), non-empty `figures` (each with a numeric
 * `value` and non-blank `label`/`unit`/`source`/`as_of`), non-empty
 * `statements` (each with a non-blank `text` and `kind` in
 * `fact`|`estimate`|`opinion`), and a non-blank `recommendation`.
 * Deliberately no `confidence` field (rev., lot A review): a numeric score
 * would dress an opinion up as a measurement, and `statements[].kind`
 * already carries that distinction.
 *
 * Every string field is checked after `.trim()` (lot D review): a lone space
 * has `.length > 0` but says nothing — `recommendation: ' '` must not pass
 * just because `recommendation: ''` doesn't.
 *
 * @returns `null` when valid, else a human-readable reason for the first
 * violation found.
 */
function validateArtifact(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'la racine doit etre un objet';
  }
  const obj = value as Record<string, unknown>;

  /** A string field is only "present" if it has non-whitespace content: `" "` is not a value. */
  const isNonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

  if (!Array.isArray(obj['hypotheses']) || obj['hypotheses'].length === 0) {
    return 'hypotheses doit etre un tableau non vide';
  }
  if (!obj['hypotheses'].every(isNonBlank)) {
    return 'chaque hypothese doit etre une chaine non vide';
  }

  if (!Array.isArray(obj['figures']) || obj['figures'].length === 0) {
    return 'figures doit etre un tableau non vide';
  }
  for (const figure of obj['figures']) {
    if (typeof figure !== 'object' || figure === null) {
      return 'chaque figure doit etre un objet';
    }
    const f = figure as Record<string, unknown>;
    if (typeof f['value'] !== 'number' || !Number.isFinite(f['value'])) {
      return `figures[].value doit etre un nombre (recu ${JSON.stringify(f['value'])})`;
    }
    for (const key of ['label', 'unit', 'source', 'as_of'] as const) {
      if (!isNonBlank(f[key])) {
        return `figures[].${key} doit etre une chaine non vide`;
      }
    }
    if (Number.isNaN(Date.parse(f['as_of'] as string))) {
      return `figures[].as_of n'est pas une date reconnaissable (recu ${JSON.stringify(f['as_of'])})`;
    }
  }

  if (!Array.isArray(obj['statements']) || obj['statements'].length === 0) {
    return 'statements doit etre un tableau non vide';
  }
  for (const statement of obj['statements']) {
    if (typeof statement !== 'object' || statement === null) {
      return 'chaque statement doit etre un objet';
    }
    const s = statement as Record<string, unknown>;
    if (!isNonBlank(s['text'])) {
      return 'statements[].text doit etre une chaine non vide';
    }
    if (typeof s['kind'] !== 'string' || !STATEMENT_KINDS.has(s['kind'])) {
      return `statements[].kind doit etre fact|estimate|opinion (recu ${JSON.stringify(s['kind'])})`;
    }
  }

  if (!isNonBlank(obj['recommendation'])) {
    return 'recommendation doit etre une chaine non vide';
  }

  return null;
}
