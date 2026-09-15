/**
 * The shared implementation behind the dashboard's "System prompt" editor
 * (`GET/PUT /api/admin/persona`, `GET /api/admin/persona/preview`), iteration
 * 5 of the feature blitz ("system prompt & voix editables depuis le
 * dashboard"). Same shape as `policy.ts`'s `patchAgentPolicy`/`testAgentPolicy`:
 * plain functions with no HTTP concern baked in, wired into `AdminActions` by
 * `admin-actions.ts`.
 *
 * `setPersona` NEVER writes `agent.yaml` itself: the atomic-write-with-.bak
 * path already lives in `admin-actions.ts`'s `writeAgentConfig`, injected
 * here (`writeConfig`) and reused verbatim, exactly like `patchAgentPolicy`
 * does -- no second, divergent way to persist `agent.yaml`. `voice.md` has no
 * such shared path (it isn't validated YAML), so `writeVoiceMd` is injected
 * the same way for symmetry and to keep the atomic-write logic in one place.
 *
 * `previewSystemPrompt` calls `@aziz/agent-host`'s real, exported
 * `buildAgentSystemPrompt` directly -- the SAME function the live runtime
 * calls to open every session (`runtime.ts`) -- never a re-implementation.
 * The two inputs that only exist inside a live session (the recalled-memory
 * digest, the team brief) are not available here, so they are passed as a
 * literal placeholder rather than left empty (which would silently hide a
 * whole section of the real prompt) or fabricated.
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseAgentConfig, type AgentConfig } from '@aziz/core';
import { buildAgentSystemPrompt } from '@aziz/agent-host';
import type {
  AdminPersonaDiffResult,
  AdminPersonaHistoryResult,
  AdminPersonaResult,
  AdminPersonaVersion,
  AdminPersonaVersionDetail,
  AdminPreviewPromptResult,
  AdminRestorePersonaResult,
  AdminSetPersonaParams,
  AdminSetPersonaResult,
} from '@aziz/web';
import { diffLines } from '@aziz/web';
import { parseDocument } from 'yaml';

import { humanActor } from '../company-store.js';
import { agentPaths, pathExists } from '../home.js';

/** What every session's system prompt marks {@link buildAgentSystemPrompt}'s `memoryDigest`/`teamBrief` as, outside of one. */
export const RUNTIME_INJECTED_PLACEHOLDER = '[injecté par tour]';

/**
 * How many versions of an agent's system prompt are kept on disk.
 *
 * Fifty is the point where the list stops being scannable, and each version
 * is a whole persona plus a whole voice guide -- a few kilobytes. Past the
 * cap the OLDEST versions are evicted; the CURRENT state is never one of
 * them, because it lives in `agent.yaml`/`voice.md`, not in this directory.
 */
export const PERSONA_HISTORY_CAP = 50;

const PERSONA_HISTORY_DIR = 'persona-history';

/** `state/persona-history/` for one agent. */
function personaHistoryDir(azizHome: string, agent: string): string {
  return join(agentPaths(azizHome, agent).stateDir, PERSONA_HISTORY_DIR);
}

/**
 * A version id: the ISO-8601 instant with `:` and `.` replaced by `-`, so it
 * is a legal filename everywhere AND still sorts lexically in chronological
 * order (which is what makes eviction and "newest first" a plain `sort()`).
 */
function versionId(at: Date): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

/** Reject anything that is not a version id before it ever becomes a path segment. */
function isVersionId(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(value);
}

interface StoredPersonaVersion {
  savedAt: string;
  actor: string;
  note?: string;
  persona: string;
  voiceMd: string;
}

function toVersionSummary(id: string, stored: StoredPersonaVersion): AdminPersonaVersion {
  return {
    id,
    savedAt: stored.savedAt,
    actor: stored.actor,
    ...(stored.note !== undefined && stored.note !== '' ? { note: stored.note } : {}),
    personaChars: stored.persona.length,
    voiceChars: stored.voiceMd.length,
  };
}

/** Every version file's id, oldest first. Missing directory means "no history yet". */
async function versionIds(azizHome: string, agent: string): Promise<string[]> {
  try {
    const entries = await readdir(personaHistoryDir(azizHome, agent));
    return entries
      .filter((entry) => entry.endsWith('.json') && isVersionId(entry.slice(0, -'.json'.length)))
      .map((entry) => entry.slice(0, -'.json'.length))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function readVersion(
  azizHome: string,
  agent: string,
  id: string,
): Promise<StoredPersonaVersion | null> {
  if (!isVersionId(id)) return null;
  try {
    const raw = await readFile(join(personaHistoryDir(azizHome, agent), `${id}.json`), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const persona = record['persona'];
    const voiceMd = record['voiceMd'];
    if (typeof persona !== 'string' || typeof voiceMd !== 'string') return null;
    return {
      savedAt: typeof record['savedAt'] === 'string' ? record['savedAt'] : '',
      actor: typeof record['actor'] === 'string' ? record['actor'] : 'inconnu',
      ...(typeof record['note'] === 'string' ? { note: record['note'] } : {}),
      persona,
      voiceMd,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null;
  }
}

/**
 * Snapshot the persona and voice guide as they are RIGHT NOW, under a fresh
 * version id, then evict past {@link PERSONA_HISTORY_CAP}.
 *
 * Called by {@link setPersona} AFTER a successful write, so a version always
 * records a state that actually reached disk -- never an edit that failed
 * validation. Failing to record a version never fails the save: the operator's
 * change is the product, the history is the audit trail on top of it, and
 * losing the second must not lose the first.
 */
export async function recordPersonaVersion(
  azizHome: string,
  agent: string,
  input: { persona: string; voiceMd: string; actor: string; note?: string | undefined },
  at: Date = new Date(),
): Promise<string> {
  const dir = personaHistoryDir(azizHome, agent);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const id = versionId(at);
  const stored: StoredPersonaVersion = {
    savedAt: at.toISOString(),
    actor: input.actor,
    ...(input.note !== undefined && input.note !== '' ? { note: input.note } : {}),
    persona: input.persona,
    voiceMd: input.voiceMd,
  };
  const target = join(dir, `${id}.json`);
  const tmpPath = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmpPath, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpPath, target);

  const ids = await versionIds(azizHome, agent);
  for (const stale of ids.slice(0, Math.max(0, ids.length - PERSONA_HISTORY_CAP))) {
    await rm(join(dir, `${stale}.json`), { force: true });
  }
  return id;
}

/** Every saved version, newest first, without their full text. */
export async function listPersonaHistory(
  azizHome: string,
  agent: string,
): Promise<AdminPersonaHistoryResult> {
  const ids = (await versionIds(azizHome, agent)).reverse();
  const versions: AdminPersonaVersion[] = [];
  for (const id of ids) {
    const stored = await readVersion(azizHome, agent, id);
    if (stored !== null) versions.push(toVersionSummary(id, stored));
  }
  return { versions, cap: PERSONA_HISTORY_CAP };
}

/** One version, in full. Throws when it does not exist -- the route turns that into a 404. */
export async function getPersonaVersion(
  azizHome: string,
  agent: string,
  id: string,
): Promise<AdminPersonaVersionDetail> {
  const stored = await readVersion(azizHome, agent, id);
  if (stored === null) {
    throw new Error(`version "${id}" introuvable pour l'agent "${agent}"`);
  }
  return { ...toVersionSummary(id, stored), persona: stored.persona, voiceMd: stored.voiceMd };
}

/**
 * Diff version `id` against `to` -- another version, or the CURRENT
 * persona/voice when `to` is omitted, which is the comparison that actually
 * precedes a restore ("what would change if I clicked Restaurer?").
 */
export async function diffPersonaVersion(
  azizHome: string,
  agent: string,
  id: string,
  to: string | undefined,
): Promise<AdminPersonaDiffResult> {
  const from = await readVersion(azizHome, agent, id);
  if (from === null) {
    throw new Error(`version "${id}" introuvable pour l'agent "${agent}"`);
  }
  let target: { persona: string; voiceMd: string };
  let toLabel: string;
  if (to === undefined || to === '' || to === 'current') {
    const current = await getPersona(azizHome, agent);
    target = { persona: current.persona, voiceMd: current.voiceMd };
    toLabel = 'current';
  } else {
    const other = await readVersion(azizHome, agent, to);
    if (other === null) {
      throw new Error(`version "${to}" introuvable pour l'agent "${agent}"`);
    }
    target = { persona: other.persona, voiceMd: other.voiceMd };
    toLabel = to;
  }
  return {
    from: id,
    to: toLabel,
    persona: diffLines(from.persona, target.persona),
    voice: diffLines(from.voiceMd, target.voiceMd),
  };
}

/**
 * Restore a version: a NEW save of its content, not a rewrite of history.
 *
 * The restore therefore produces its OWN version entry (through
 * {@link setPersona}), so the trail reads "v3, v4, then v3's text again as
 * v5" -- an operator can always undo the undo, and nothing is ever removed
 * from the record.
 */
export async function restorePersonaVersion(
  azizHome: string,
  agent: string,
  id: string,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
  writeVoice: (agent: string, voiceMd: string) => Promise<void>,
): Promise<AdminRestorePersonaResult> {
  const stored = await readVersion(azizHome, agent, id);
  if (stored === null) {
    return { ok: false, error: `version "${id}" introuvable pour l'agent "${agent}"` };
  }
  return setPersona(
    azizHome,
    agent,
    {
      persona: stored.persona,
      voiceMd: stored.voiceMd,
      note: `restauration de la version ${id}`,
    },
    writeConfig,
    writeVoice,
  );
}

interface WriteConfigResult {
  ok: boolean;
  error?: string | undefined;
}

/** Read `agent.yaml`'s `persona` field and `voice.md` (empty string if the file does not exist). */
export async function getPersona(azizHome: string, agent: string): Promise<AdminPersonaResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const yamlText = await readFile(paths.agentYaml, 'utf8');
  const config = parseAgentConfig(yamlText);
  let voiceMd = '';
  try {
    voiceMd = await readFile(paths.voiceMd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { persona: config.persona, voiceMd };
}

/**
 * Apply a partial `{persona?, voiceMd?}` update. `persona` is validated
 * against the real `agent.yaml` schema BEFORE anything is written: if the
 * agent's CURRENT `agent.yaml` fails to parse, or the edited document fails
 * `parseAgentConfig` after the change, the whole call is refused with `ok:
 * false` and neither file is touched.
 *
 * When BOTH fields are given, the two writes (`agent.yaml` then `voice.md`)
 * are made atomic AS A PAIR, not just individually: `writeConfig` already
 * writes `agent.yaml` atomically (tmp + rename, with a `.bak` of the
 * previous content -- see `admin-actions.ts`'s `writeAgentConfig`) and
 * {@link writeVoiceMd} does the same for `voice.md`, but neither knows about
 * the other. So if `agent.yaml` is written successfully and the SECOND write
 * (`voice.md`) then fails, `agent.yaml` is restored to its pre-call content
 * here -- the exact same bytes `writeConfig` just backed up as `.bak` --
 * rather than leaving persona changed while voice.md silently stayed stale
 * (or vice versa is impossible: `voice.md` is always the second write in
 * this function, so the only half-applied state this call can ever produce
 * is "persona written, voice.md not", and that is exactly the state this
 * restores out of).
 */
export async function setPersona(
  azizHome: string,
  agent: string,
  patch: AdminSetPersonaParams,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
  writeVoiceMd: (agent: string, voiceMd: string) => Promise<void>,
): Promise<AdminSetPersonaResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable` };
  }

  let personaWritten = false;
  let previousYamlText: string | undefined;

  if (patch.persona !== undefined) {
    const yamlText = await readFile(paths.agentYaml, 'utf8');
    previousYamlText = yamlText;
    // Refuse to touch a document we can't already parse -- same guard
    // `patchAgentPolicy` applies before editing `policy`.
    try {
      parseAgentConfig(yamlText);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0) {
      return {
        ok: false,
        error: `Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`,
      };
    }
    doc.setIn(['persona'], patch.persona);
    const updated = String(doc);
    try {
      parseAgentConfig(updated);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const written = await writeConfig(agent, updated);
    if (!written.ok) {
      return { ok: false, error: written.error };
    }
    personaWritten = true;
  }

  if (patch.voiceMd !== undefined) {
    try {
      await writeVoiceMd(agent, patch.voiceMd);
    } catch (error) {
      if (personaWritten && previousYamlText !== undefined) {
        // Best-effort restore: never let a rollback failure hide the real
        // error that triggered it.
        await writeConfig(agent, previousYamlText).catch(() => undefined);
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Version the RESULT, not the patch: a partial edit still produces a
  // complete, restorable snapshot, and it is read back from disk so what is
  // recorded is exactly what an operator would get by restoring it.
  //
  // Never fatal. The save already succeeded and is what the operator asked
  // for; a history directory that could not be written is a degraded audit
  // trail, not a reason to report the edit as failed.
  try {
    const current = await getPersona(azizHome, agent);
    await recordPersonaVersion(azizHome, agent, {
      persona: current.persona,
      voiceMd: current.voiceMd,
      actor: humanActor().name,
      note: patch.note,
    });
  } catch (error) {
    console.error(
      "aziz persona: impossible d'enregistrer la version dans persona-history",
      error instanceof Error ? error.message : error,
    );
  }

  return { ok: true };
}

/**
 * Assemble the exact system prompt {@link buildAgentSystemPrompt} would
 * produce for `agent` right now, marking the two session-only inputs
 * ({@link RUNTIME_INJECTED_PLACEHOLDER}) instead of leaving them empty.
 */
export async function previewSystemPrompt(
  azizHome: string,
  agent: string,
): Promise<AdminPreviewPromptResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const yamlText = await readFile(paths.agentYaml, 'utf8');
  const config: AgentConfig = parseAgentConfig(yamlText);
  let voiceGuide = '';
  try {
    voiceGuide = await readFile(paths.voiceMd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const prompt = buildAgentSystemPrompt(
    config,
    voiceGuide,
    RUNTIME_INJECTED_PLACEHOLDER,
    RUNTIME_INJECTED_PLACEHOLDER,
  );
  return { prompt };
}

/**
 * Write `voice.md` atomically (tmp + rename), with a timestamped `.bak`
 * copy of whatever was there before -- same shape as `admin-actions.ts`'s
 * `writeAgentConfig`, minus schema validation (voice.md is free text, not
 * YAML). No backup is written when the file did not exist yet (nothing to
 * back up).
 */
export async function writeVoiceMd(
  azizHome: string,
  agent: string,
  voiceMd: string,
): Promise<void> {
  const paths = agentPaths(azizHome, agent);
  if (await pathExists(paths.voiceMd)) {
    const existing = await readFile(paths.voiceMd, 'utf8');
    const backupPath = `${paths.voiceMd}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    await writeFile(backupPath, existing, { mode: 0o600 });
  }
  const tmpPath = `${paths.voiceMd}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmpPath, voiceMd, { mode: 0o600 });
  await rename(tmpPath, paths.voiceMd);
}
