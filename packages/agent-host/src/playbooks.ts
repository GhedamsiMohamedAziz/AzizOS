/**
 * Playbooks: markdown-structured methods, not arbitrary JS (phase 4, plan
 * decision 1 / revision 2 §3).
 *
 * A playbook is one `playbooks/*.md` file at the repo root: a validated YAML
 * frontmatter (`name`, `description`, `steps`) plus a body of imperative
 * method the agent should follow. `loadPlaybookRegistry` reads every file
 * once, validates it with zod, and freezes the result into a
 * {@link PlaybookRegistry} that cannot gain or lose entries afterwards --
 * there is no "load one more playbook at runtime" path, on purpose: the set
 * of playbooks is part of the product, not something a task can extend.
 *
 * `resolvePlaybook` is the only way back from an untrusted name (a task's
 * `playbook:<name>` reference) to a {@link Playbook}: an unknown or
 * malformed name resolves to `null`, never to a partial match or a throw --
 * the caller (`autonomy.ts`) journals that as `playbook.unknown` and moves
 * on, exactly like an unrecognised `autonomy.self_assign` token is inert
 * rather than permissive.
 *
 * `renderPlaybookForPrompt` frames the method as the PRODUCT's own content --
 * not `fenceExternalContent` (revision 2 §3: playbooks are files in this
 * repo, curated and reviewed, never a task's free-text description). It
 * still runs through {@link fenceContent}'s closing-tag neutralization as a
 * defense-in-depth measure, but the framing tells the model this is method,
 * not data to be skeptical of.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';
import { parse as parseYaml } from 'yaml';

import { fenceContent } from '@aziz/core';

/** The only shape a playbook name may take -- same discipline as agent names. */
export const PLAYBOOK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** One step of a playbook, as declared in its frontmatter. */
export interface PlaybookStep {
  title: string;
  exit_criteria: string;
}

/** A loaded, validated playbook. */
export interface Playbook {
  name: string;
  description: string;
  steps: readonly PlaybookStep[];
  /** The markdown body after the frontmatter, trimmed. */
  body: string;
}

const stepSchema = z
  .object({
    title: z.string().min(1),
    exit_criteria: z.string().min(1),
  })
  .strict();

const frontmatterSchema = z
  .object({
    name: z.string().regex(PLAYBOOK_NAME_PATTERN),
    description: z.string().min(1),
    steps: z.array(stepSchema).min(1),
  })
  .strict();

/** `---\n<yaml>\n---\n<body>`, tolerant of `\r\n` and a missing trailing newline. */
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * Parse one playbook file's raw text. Throws on anything that is not a
 * valid, self-consistent playbook -- a broken playbook must fail loudly at
 * load time, never silently become unavailable.
 *
 * @param fileName Basename (e.g. `"ship-feature.md"`), used both in error
 *   messages and to cross-check the frontmatter's declared `name`.
 */
export function parsePlaybookFile(fileName: string, raw: string): Playbook {
  const match = FRONTMATTER_PATTERN.exec(raw);
  if (match === null) {
    throw new Error(
      `playbook "${fileName}" has no YAML frontmatter (expected "---" fenced block at the top)`,
    );
  }
  const [, frontmatterText = '', body = ''] = match;

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(frontmatterText);
  } catch (error) {
    throw new Error(
      `playbook "${fileName}" has invalid YAML frontmatter: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const result = frontmatterSchema.safeParse(parsedYaml);
  if (!result.success) {
    throw new Error(`playbook "${fileName}" has invalid frontmatter: ${result.error.message}`);
  }

  const expectedName = fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName;
  if (result.data.name !== expectedName) {
    throw new Error(
      `playbook "${fileName}" declares name "${result.data.name}", ` +
        `expected "${expectedName}" (the frontmatter name must match its filename)`,
    );
  }

  return {
    name: result.data.name,
    description: result.data.description,
    steps: result.data.steps,
    body: body.trim(),
  };
}

/**
 * An immutable set of playbooks, resolved by name. Built once by
 * {@link loadPlaybookRegistry} and never mutated afterwards -- there is
 * deliberately no `add`/`set` method, so a registry handed to the autonomy
 * loop cannot be grown by anything running after load time.
 */
export class PlaybookRegistry {
  private readonly playbooks: ReadonlyMap<string, Playbook>;

  private constructor(playbooks: ReadonlyMap<string, Playbook>) {
    this.playbooks = playbooks;
  }

  /** Build a frozen registry from an already-parsed list. Rejects duplicate names. */
  static from(playbooks: readonly Playbook[]): PlaybookRegistry {
    const map = new Map<string, Playbook>();
    for (const playbook of playbooks) {
      if (map.has(playbook.name)) {
        throw new Error(`playbook "${playbook.name}" is defined more than once`);
      }
      map.set(playbook.name, playbook);
    }
    return new PlaybookRegistry(map);
  }

  get(name: string): Playbook | undefined {
    return this.playbooks.get(name);
  }

  has(name: string): boolean {
    return this.playbooks.has(name);
  }

  /** Every playbook name in the registry, sorted. */
  names(): string[] {
    return [...this.playbooks.keys()].sort();
  }
}

/**
 * Load every `*.md` file directly under `dir` as a playbook, and freeze them
 * into a {@link PlaybookRegistry}.
 *
 * Fails closed: one malformed file aborts the whole load (throws) rather
 * than silently producing a registry missing an entry -- a playbook the host
 * believes exists but does not is a worse failure than refusing to start.
 */
export async function loadPlaybookRegistry(dir: string): Promise<PlaybookRegistry> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();

  const playbooks: Playbook[] = [];
  for (const file of files) {
    const raw = await readFile(join(dir, file), 'utf8');
    playbooks.push(parsePlaybookFile(file, raw));
  }
  return PlaybookRegistry.from(playbooks);
}

/**
 * Resolve an untrusted `name` against `registry`. Returns `null` for anything
 * that is not both shaped like a playbook name AND present in the registry --
 * never throws, so a caller can treat "unresolvable" uniformly whether the
 * name was hostile or merely unknown.
 */
export function resolvePlaybook(registry: PlaybookRegistry, name: string): Playbook | null {
  if (!PLAYBOOK_NAME_PATTERN.test(name)) {
    return null;
  }
  return registry.get(name) ?? null;
}

/**
 * Render a playbook as the METHOD section of a task prompt.
 *
 * Framed as the product's own content (see module doc) -- `fenceContent`
 * still neutralizes any accidental closing tag inside the body as a
 * defense-in-depth measure, even though playbooks are reviewed repo content,
 * never task-supplied text.
 */
export function renderPlaybookForPrompt(playbook: Playbook): string {
  const steps = playbook.steps
    .map(
      (step, index) =>
        `${String(index + 1)}. ${step.title} -- critere de sortie : ${step.exit_criteria}`,
    )
    .join('\n');
  const content = [
    `Methode du produit -- playbook "${playbook.name}" : ${playbook.description}`,
    '',
    'Etapes attendues, dans cet ordre :',
    steps,
    '',
    playbook.body,
  ].join('\n');
  return fenceContent('playbook_method', content, { name: playbook.name });
}
