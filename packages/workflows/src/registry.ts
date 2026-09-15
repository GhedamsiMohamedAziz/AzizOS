/**
 * `$AZIZ_HOME/workflows/` — where definitions live, and the only way in and
 * out of it (plan §6: « les définitions vivent dans `$AZIZ_HOME/workflows/`,
 * données d'exploitation, éditables dans l'UI »).
 *
 * Three invariants, all enforced here rather than by convention:
 *
 * 1. **The file name IS the workflow name.** `rapport-hebdo.yaml` must
 *    declare `name: rapport-hebdo`. Otherwise `aziz workflow show
 *    rapport-hebdo` and "the file called rapport-hebdo" are two different
 *    things, and one of them is wrong.
 * 2. **Nothing invalid is ever written.** Every write goes through
 *    {@link saveDefinition}, which validates first, writes to a temporary
 *    file, and renames — so a crash mid-write leaves the previous definition
 *    intact rather than a half-file the engine would refuse at 08:00.
 * 3. **Every write is versioned.** The previous content is copied to
 *    `.history/<name>/<instant>.yaml` before being replaced, capped at
 *    {@link HISTORY_CAP} snapshots, so "restore the version from before the
 *    change" is a file copy and not an archaeology exercise.
 *
 * `setEnabled` edits the document rather than re-rendering it, exactly like
 * `withClaudeConfigDir` in `packages/core/src/schema.ts`: an operator's
 * comments are the reason their YAML is readable six months later, and
 * flipping a boolean must not cost them.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { parseDocument } from 'yaml';

import { WorkflowValidationError } from './errors.js';
import { parseWorkflowDefinition, type ValidatedWorkflow } from './validate.js';

/** How many past versions of one definition are kept. */
export const HISTORY_CAP = 50;

/** `$AZIZ_HOME/workflows`. */
export function workflowsDir(azizHome: string): string {
  return join(azizHome, 'workflows');
}

/**
 * The shape a workflow name may have, and the ONLY shape.
 *
 * It is the file name, so it is also a path segment: `../agents/leo/agent`
 * used to be accepted here and turned into a read of any `.yaml` the process
 * could open (threat model H2, reachable with a `viewer` token). The pattern
 * admits no `/`, no `.` and no `..`, which is what makes
 * {@link definitionPath} safe by construction rather than by luck.
 */
export const WORKFLOW_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

/** Thrown when a workflow name could escape `$AZIZ_HOME/workflows/`. */
export class InvalidWorkflowNameError extends Error {
  /** The rejected name, verbatim. */
  readonly workflowName: string;

  constructor(workflowName: string) {
    super(
      `nom de workflow invalide : ${JSON.stringify(workflowName)} (attendu ${String(WORKFLOW_NAME_PATTERN)})`,
    );
    this.name = 'InvalidWorkflowNameError';
    this.workflowName = workflowName;
  }
}

/** True when `name` is a legal workflow name. */
export function isValidWorkflowName(name: string): boolean {
  return WORKFLOW_NAME_PATTERN.test(name);
}

/**
 * Validate a workflow name, or throw.
 *
 * @throws {InvalidWorkflowNameError}
 */
export function assertWorkflowName(name: string): string {
  if (!isValidWorkflowName(name)) {
    throw new InvalidWorkflowNameError(name);
  }
  return name;
}

/**
 * Refuse a computed path that does not sit directly under `dir`.
 *
 * Belt to {@link assertWorkflowName}'s braces, and the check the threat model
 * asks for by name: even if a future caller builds a path some other way, the
 * containment property is re-proved on the resolved, canonical strings rather
 * than assumed from the input's shape.
 *
 * @throws {InvalidWorkflowNameError}
 */
function assertInside(dir: string, path: string, name: string): string {
  const root = resolve(dir);
  if (!resolve(path).startsWith(root + sep)) {
    throw new InvalidWorkflowNameError(name);
  }
  return path;
}

/**
 * `$AZIZ_HOME/workflows/<name>.yaml`.
 *
 * @throws {InvalidWorkflowNameError} when `name` is not a legal workflow name,
 *   or when the result would land outside `$AZIZ_HOME/workflows/`.
 */
export function definitionPath(azizHome: string, name: string): string {
  const dir = workflowsDir(azizHome);
  return assertInside(dir, join(dir, `${assertWorkflowName(name)}.yaml`), name);
}

/**
 * `$AZIZ_HOME/workflows/.history/<name>`.
 *
 * @throws {InvalidWorkflowNameError} same contract as {@link definitionPath}.
 */
export function historyDir(azizHome: string, name: string): string {
  const dir = join(workflowsDir(azizHome), '.history');
  return assertInside(dir, join(dir, assertWorkflowName(name)), name);
}

/** A loaded definition and where it came from. */
export interface StoredWorkflow extends ValidatedWorkflow {
  /** Absolute path of the file it was read from. */
  readonly path: string;
}

/** An instant, as a file-name-safe string (`:` is not portable). */
function instantSlug(at: Date): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

/** Ensure `$AZIZ_HOME/workflows` exists, 0700 like every other state directory. */
async function ensureWorkflowsDir(azizHome: string): Promise<string> {
  const dir = workflowsDir(azizHome);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Write `content` to `target` atomically: a full temporary file, then a rename. */
async function writeAtomic(target: string, content: string): Promise<void> {
  const temporary = `${target}.tmp-${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, content, { mode: 0o600 });
  try {
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Validate `yamlText` and check that it declares `expectedName`.
 *
 * @throws {WorkflowValidationError}
 */
function parseAs(expectedName: string, yamlText: string, origin: string): ValidatedWorkflow {
  const parsed = parseWorkflowDefinition(yamlText);
  if (parsed.definition.name !== expectedName) {
    throw new WorkflowValidationError([
      {
        path: 'name',
        message: `le nom déclaré ("${parsed.definition.name}") ne correspond pas au fichier "${origin}" (attendu "${expectedName}")`,
      },
    ]);
  }
  return parsed;
}

/**
 * Load one definition by name.
 *
 * @throws {WorkflowValidationError} when the file is invalid, or declares a
 *   different name.
 * @throws {Error} (ENOENT) when there is no such definition.
 */
export async function loadDefinition(azizHome: string, name: string): Promise<StoredWorkflow> {
  const path = definitionPath(azizHome, name);
  const yamlText = await readFile(path, 'utf8');
  return { ...parseAs(name, yamlText, `${name}.yaml`), path };
}

/**
 * Load every definition, sorted by name.
 *
 * A broken file is a loud failure, not a missing entry: the registry only
 * ever receives files that {@link saveDefinition} validated, so an invalid
 * one means something else edited the directory — and silently hiding it
 * would mean an operator's Friday report simply stops happening, with nothing
 * on screen to say why. Same posture as the playbook registry.
 *
 * @throws {WorkflowValidationError} on the first invalid file.
 */
export async function listDefinitions(azizHome: string): Promise<StoredWorkflow[]> {
  const dir = workflowsDir(azizHome);
  let entries: string[];
  try {
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.yaml'))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const out: StoredWorkflow[] = [];
  for (const fileName of entries) {
    const name = fileName.slice(0, -'.yaml'.length);
    const path = join(dir, fileName);
    const yamlText = await readFile(path, 'utf8');
    out.push({ ...parseAs(name, yamlText, fileName), path });
  }
  return out;
}

/** Snapshot the current content of `name` (if any) into its history, capped. */
async function snapshot(azizHome: string, name: string, at: Date): Promise<void> {
  let previous: string;
  try {
    previous = await readFile(definitionPath(azizHome, name), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  const dir = historyDir(azizHome, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomic(join(dir, `${instantSlug(at)}.yaml`), previous);

  const kept = (await readdir(dir)).filter((entry) => entry.endsWith('.yaml')).sort();
  // Names are ISO instants, so lexicographic order IS chronological order:
  // the oldest are at the front, and those are the ones that go.
  for (const stale of kept.slice(0, Math.max(0, kept.length - HISTORY_CAP))) {
    await rm(join(dir, stale), { force: true });
  }
}

/**
 * Validate `yamlText` and write it as `$AZIZ_HOME/workflows/<name>.yaml`,
 * snapshotting whatever was there before.
 *
 * @param yamlText The definition source. Its own `name:` decides the file.
 * @param at Instant used for the history snapshot's file name (injected so a
 *   test can write fifty versions without waiting fifty milliseconds).
 * @returns The validated definition, and the path it now lives at.
 * @throws {WorkflowValidationError}
 */
export async function saveDefinition(
  azizHome: string,
  yamlText: string,
  at: Date = new Date(),
): Promise<StoredWorkflow> {
  const parsed = parseWorkflowDefinition(yamlText);
  const name = parsed.definition.name;
  await ensureWorkflowsDir(azizHome);
  await snapshot(azizHome, name, at);
  const path = definitionPath(azizHome, name);
  await writeAtomic(path, yamlText);
  return { ...parsed, path };
}

/**
 * Copy a definition file from anywhere on disk into the registry, validating
 * it first (`aziz workflow import`).
 *
 * @throws {WorkflowValidationError}
 */
export async function importDefinition(
  azizHome: string,
  filePath: string,
  at: Date = new Date(),
): Promise<StoredWorkflow> {
  return saveDefinition(azizHome, await readFile(filePath, 'utf8'), at);
}

/**
 * Flip `enabled:` on a stored definition, preserving comments and layout.
 *
 * Returns the definition unchanged (and writes nothing, so no history entry
 * is burned) when it is already in the requested state: `aziz workflow
 * enable` run twice is a no-op, not two versions.
 *
 * @throws {WorkflowValidationError} when the stored file, or the result, is
 *   not a valid definition.
 */
export async function setEnabled(
  azizHome: string,
  name: string,
  enabled: boolean,
  at: Date = new Date(),
): Promise<StoredWorkflow> {
  const current = await loadDefinition(azizHome, name);
  if (current.definition.enabled === enabled) {
    return current;
  }
  const yamlText = await readFile(current.path, 'utf8');
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new WorkflowValidationError([
      { path: '<racine>', message: `document YAML illisible : ${doc.errors[0]?.message ?? ''}` },
    ]);
  }
  doc.setIn(['enabled'], enabled);
  return saveDefinition(azizHome, String(doc), at);
}
