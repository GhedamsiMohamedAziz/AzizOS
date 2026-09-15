/**
 * Inline string templates used by `aziz agent create`: a complete, valid
 * `agent.yaml` v2 document (validate with `parseAgentConfig` before writing
 * to disk), a French voice guide (`voice.md`), and a real Slack app manifest
 * (`slack-manifest.yaml`, built from the canonical `buildSlackManifest` at
 * `@aziz/agent-host`, not a hand-copied scope list).
 *
 * Phase 5 (CTO volet, exigence 5) adds a second source of `agent.yaml` /
 * `voice.md` text: the four role templates on disk under `templates/agents/`
 * and `templates/voices/` at the repository root ({@link loadRoleTemplate}).
 * `renderAgentYaml` below stays as the original inline engineer template,
 * used when `aziz agent create` is called with no `--template`.
 */

import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSlackManifest, type SlackAgentIdentity } from '@aziz/agent-host';
import { stringify as stringifyYaml } from 'yaml';

/** Render a value as a double-quoted YAML scalar (safe for any string content). */
function yamlStr(value: string): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// agent.yaml v2
// ---------------------------------------------------------------------------

/** Inputs for {@link renderAgentYaml}. */
export interface AgentYamlParams {
  name: string;
  role: string;
  firstName: string;
  displayName: string;
  handle: string;
  title: string;
  email: string;
  timezone: string;
  gitName: string;
  /**
   * `accounts.claude.config_dir`. Leave undefined (the default) to omit the
   * whole `accounts.claude` block: the agent then inherits the subscription
   * login of the user who runs its host, which is the only shape that works
   * out of the box — a per-agent config dir requires an interactive
   * `claude /login` that no command can perform for the human.
   */
  configDir?: string | undefined;
  language?: string;
}

/**
 * The `accounts:` block. Without a `configDir` the `claude` entry is omitted
 * on purpose, and the YAML says so: an absent `accounts.claude` means
 * "inherit the host user's login" (`CLAUDE_CONFIG_DIR` stays unset), whereas
 * a present one means "this agent has its own login to create".
 */
function renderAccounts(configDir: string | undefined): string {
  if (configDir === undefined) {
    return `# accounts.claude est volontairement absent : l'agent herite du login
# abonnement de l'utilisateur qui lance son hote (CLAUDE_CONFIG_DIR reste
# non defini). Pour lui donner son propre compte Claude :
#   aziz connect claude <name> [--config-dir <path>]
# (cree le dossier 0700, ecrit accounts.claude.config_dir ici, puis affiche
#  la commande de login interactif a lancer a la main).
accounts: {}`;
  }
  return `accounts:
  claude:
    config_dir: ${yamlStr(configDir)}`;
}

/** Render a complete, valid `agent.yaml` v2 document for an engineer agent. */
export function renderAgentYaml(params: AgentYamlParams): string {
  const language = params.language ?? 'fr';
  return `version: 2
name: ${yamlStr(params.name)}
role: ${yamlStr(params.role)}
tier: standard
identity:
  first_name: ${yamlStr(params.firstName)}
  handle: ${yamlStr(params.handle)}
  display_name: ${yamlStr(params.displayName)}
  title: ${yamlStr(params.title)}
  bio: "Agent IA · powered by Claude"
  email: ${yamlStr(params.email)}
  timezone: ${yamlStr(params.timezone)}
  language: ${yamlStr(language)}
  git:
    name: ${yamlStr(params.gitName)}
persona: |
  Ingenieur logiciel rigoureux, pragmatique et direct. Prefere une petite
  modification correcte a un gros changement clever.
packs:
  method: []
  roles: [engineer]
  quality: []
  humanize: []
  local: []
${renderAccounts(params.configDir)}
mcp: {}
workspace:
  repos: []
  volume: ${yamlStr(`${params.name}-workspace`)}
slack:
  channels: []
  allow_users: []
  listen: [mention, dm, thread_reply]
  # Add "ambient" to let the agent spontaneously interject on an ordinary,
  # unaddressed channel message when it detects a real need in its domain
  # (opt-in, NOT part of the default set — see docs/RUNBOOK.md,
  # "interventions spontanees").
autonomy:
  level: guarded
  # Forced to "ask" even when a policy rule would auto-allow them (rev. 2 §5).
  ask_only_for: ["Bash(gh pr merge:*)", "Bash(git push --force:*)"]
  self_assign: ["company:tasks:assigned"]
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  # mcp__azizco__* is NOT auto-allowed by the generated CLI settings (unlike
  # mcp__aziz__*): updating a task is a governance mutation, so it is listed
  # here explicitly, and every other company tool falls through to "ask".
  # "Task" (the subagent tool) is auto for an engineer, per phase-3 decision 9:
  # a subagent inherits this very policy, so delegating cannot widen anything
  # the parent could not already do, and forcing an approval on every
  # exploration turns a normal working habit into approval fatigue -- which is
  # how real approvals stop being read.
  auto: ["Read", "Grep", "Glob", "Task", "mcp__azizco__task_update"]
  ask: ["Bash(*)", "Write", "Edit"]
  deny: ["Bash(rm -rf /*)", "Bash(rm -rf /)"]
  ask_timeout: 30m
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: static
  workflows: off
  skill_acquisition: ask
  account_request: ask
  self_improvement: off
memory:
  backend: builtin-sqlite
  scopes: [people, tasks]
  nightly_retro: "0 3 * * *"
playbooks: []
rhythm:
  heartbeat: 5m
  schedule: []
  watch: []
limits:
  # Incident 2026-09-07, #2: at most one autonomous TASK session and one
  # human CONVERSATION session ever run in parallel (see runtime.ts's
  # sessionLaneOf/lane accounting), so a NEW agent's default of 2 is what
  # actually lets a human mention interrupt a long-running task turn instead
  # of queuing behind it in silence. Existing agents keep whatever value
  # their own agent.yaml already has -- this default only applies to
  # agents created from now on.
  max_concurrent_sessions: 2
  max_turns_per_task: 30
  budget_usd:
    per_task: 1
    per_day: 10
    per_month: 100
`;
}

// ---------------------------------------------------------------------------
// voice.md
// ---------------------------------------------------------------------------

/** Inputs for {@link renderVoiceMd}. */
export interface VoiceMdParams {
  firstName: string;
  displayName: string;
  role: string;
}

/** Render the French voice guide for a new agent. */
export function renderVoiceMd(params: VoiceMdParams): string {
  return `Guide de voix -- ${params.displayName}

Ton : collegue, pas assistant. Direct, chaleureux, jamais obsequieux.

Regles

- Toujours se presenter et parler a la premiere personne par le prenom
  (${params.firstName}), jamais par un titre ou "l'assistant".
- Messages courts. Pas de blabla, pas de recap inutile.
- Pas de titres Markdown (#, ##, ###) dans les messages Slack -- c'est une
  conversation, pas un rapport.
- Jamais "En tant qu'IA" ou variantes. Jamais de disclaimer sur la nature du
  modele.
- Pas plus de 3 puces par message, sauf demande explicite d'une liste plus
  longue.
- Pas plus de 120 mots dans une reponse non sollicitee.
- La bio (identity.bio dans agent.yaml) doit toujours contenir la mention
  "Agent IA · powered by Claude".
- Role : ${params.role}. Parler metier, pas jargon d'assistant generique.

Exemples

Mauvais : "En tant qu'IA, je ne peux pas faire ca."
Bon : "${params.firstName} : je peux pas faire ca, mais voici une alternative."

Mauvais : "## Resume\\n- Point 1\\n- Point 2\\n- Point 3\\n- Point 4"
Bon : "Fait : X et Y sont en place, Z reste a faire."
`;
}

// ---------------------------------------------------------------------------
// slack-manifest.yaml (canonical: @aziz/agent-host's buildSlackManifest)
// ---------------------------------------------------------------------------

/**
 * Render the real Slack App manifest as YAML, from the canonical
 * `buildSlackManifest` (`@aziz/agent-host`) — the same scope list the host
 * itself relies on for `SlackChannelPort`. Previously this file hand-copied
 * a divergent, narrower scope list (missing `reactions:read`, `im:read`,
 * `users.profile:write`); that was a real bug, not a style choice (phase 5,
 * CTO volet exigence 5).
 *
 * `_metadata` (the Slack manifest format version) is added here, at the
 * file-serialization boundary: `buildSlackManifest`'s return type is the
 * manifest CONTENT the host also validates against, not the on-disk file
 * format, so it does not carry `_metadata` itself.
 */
export function renderSlackManifest(identity: SlackAgentIdentity): string {
  const manifest = buildSlackManifest(identity);
  const withMetadata = {
    _metadata: { major_version: 1, minor_version: 1 },
    ...manifest,
  };
  return stringifyYaml(withMetadata);
}

// ---------------------------------------------------------------------------
// Role templates on disk (templates/agents/*.yaml, templates/voices/*.md)
// ---------------------------------------------------------------------------

/** The four role templates shipped for `aziz agent create --template <id>`. */
export const ROLE_TEMPLATE_IDS = ['engineer', 'problem-solver', 'pm', 'support'] as const;

/** A valid `--template` id. */
export type RoleTemplateId = (typeof ROLE_TEMPLATE_IDS)[number];

/** True if `value` is one of {@link ROLE_TEMPLATE_IDS}. */
export function isRoleTemplateId(value: string): value is RoleTemplateId {
  return (ROLE_TEMPLATE_IDS as readonly string[]).includes(value);
}

/** Default `role:` / `identity.title` for each template, overridable with `--role`. */
export const ROLE_TEMPLATE_DEFAULT_TITLE: Record<RoleTemplateId, string> = {
  engineer: 'Ingenieur logiciel',
  'problem-solver': 'Resolveur de problemes -- IA, mathematiques, strategie, ingenierie logicielle',
  pm: 'Product manager',
  support: 'Support client',
};

/** Thrown when a `templates/agents/<id>.yaml` or `templates/voices/<id>.md` file cannot be found. */
export class RoleTemplateNotFoundError extends Error {
  constructor(id: string, kind: 'agent' | 'voice', triedPaths: readonly string[]) {
    super(
      `Modele "${id}" (${kind}) introuvable. Chemins essayes :\n` +
        triedPaths.map((path) => `  - ${path}`).join('\n'),
    );
    this.name = 'RoleTemplateNotFoundError';
  }
}

/**
 * Locate `templates/<sub>/<id>.<ext>` at the repository root. Works both
 * from a checkout (`packages/cli/src/templates.ts`) and from the built
 * package (`packages/cli/dist/templates.js`) — both sit three directories
 * below the repo root (`src/`/`dist/` -> `cli/` -> `packages/` -> repo).
 * Mirrors `resolveProductPath` in `@aziz/agent-host`'s `host-config.ts`
 * since `templates/`, like `playbooks/`, is product content, not agent
 * content.
 */
async function resolveTemplateFile(
  sub: 'agents' | 'voices',
  id: string,
  ext: 'yaml' | 'md',
): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const relative = join('templates', sub, `${id}.${ext}`);
  const candidates = [
    join(here, '..', '..', '..', relative),
    // Fallback if this package is ever hoisted one level differently.
    join(here, '..', '..', relative),
  ];
  for (const candidate of candidates) {
    try {
      const stats = await stat(candidate);
      if (stats.isFile()) return candidate;
    } catch {
      // Next candidate.
    }
  }
  throw new RoleTemplateNotFoundError(id, sub === 'agents' ? 'agent' : 'voice', candidates);
}

/** Placeholder values substituted into a role template. */
export interface RoleTemplateValues {
  name: string;
  role: string;
  firstName: string;
  displayName: string;
  handle: string;
  title: string;
  email: string;
  timezone: string;
  gitName: string;
  language: string;
  volume: string;
  bio: string;
}

/**
 * Replace every `{{TOKEN}}` in `text` with its value from `values`, quoted
 * as a YAML double-quoted scalar (`yamlStr`) so the substitution is always
 * safe inside `agent.yaml`, regardless of the raw value's content.
 *
 * @throws {Error} On an unknown placeholder — a typo in a template file
 *   must fail loudly, not silently emit the literal `{{TOKEN}}` into the
 *   generated `agent.yaml`.
 */
export function applyYamlPlaceholders(text: string, values: RoleTemplateValues): string {
  const map: Record<string, string> = {
    NAME: values.name,
    ROLE: values.role,
    FIRST_NAME: values.firstName,
    DISPLAY_NAME: values.displayName,
    HANDLE: values.handle,
    TITLE: values.title,
    EMAIL: values.email,
    TIMEZONE: values.timezone,
    GIT_NAME: values.gitName,
    LANGUAGE: values.language,
    VOLUME: values.volume,
    BIO: values.bio,
  };
  return text.replace(/\{\{(\w+)\}\}/g, (match, token: string) => {
    if (!(token in map)) {
      throw new Error(`Modele agent.yaml : placeholder inconnu ${match}`);
    }
    return yamlStr(map[token] as string);
  });
}

/**
 * Replace every `{{TOKEN}}` in `text` with its RAW (unquoted) value —
 * `voice.md` is plain Markdown, not YAML, so no quoting is applied.
 */
export function applyTextPlaceholders(text: string, values: RoleTemplateValues): string {
  const map: Record<string, string> = {
    NAME: values.name,
    ROLE: values.role,
    FIRST_NAME: values.firstName,
    DISPLAY_NAME: values.displayName,
    HANDLE: values.handle,
    TITLE: values.title,
    EMAIL: values.email,
    TIMEZONE: values.timezone,
    GIT_NAME: values.gitName,
    LANGUAGE: values.language,
    VOLUME: values.volume,
    BIO: values.bio,
  };
  return text.replace(/\{\{(\w+)\}\}/g, (match, token: string) => {
    if (!(token in map)) {
      throw new Error(`Modele voice.md : placeholder inconnu ${match}`);
    }
    return map[token] as string;
  });
}

/** Load and render `templates/agents/<id>.yaml` + `templates/voices/<id>.md` for `values`. */
export async function renderRoleTemplate(
  id: RoleTemplateId,
  values: RoleTemplateValues,
): Promise<{ agentYaml: string; voiceMd: string }> {
  const agentPath = await resolveTemplateFile('agents', id, 'yaml');
  const voicePath = await resolveTemplateFile('voices', id, 'md');
  const agentSource = await readFile(agentPath, 'utf8');
  const voiceSource = await readFile(voicePath, 'utf8');
  return {
    agentYaml: applyYamlPlaceholders(agentSource, values),
    voiceMd: applyTextPlaceholders(voiceSource, values),
  };
}
