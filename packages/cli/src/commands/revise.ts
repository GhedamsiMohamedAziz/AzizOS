/**
 * `aziz revise|revisions|rollback` -- versioned `agent.yaml` history (phase
 * 3, lot F, decisions 1 and revision 2 §2).
 *
 * `reviseConfig`/`rollback` are deliberately NOT MCP tools: an agent must
 * never revise its own config, so only this human-run CLI (and, later, an
 * admin API) may call `Company.reviseConfig`.
 *
 * `aziz rollback` restores an old `agent.yaml` on disk. There is no separate
 * "rollback" write path in `@aziz/company` (by design, per the plan): the
 * restored YAML is re-submitted through `reviseConfig` itself, with a comment
 * recording where it came from. The revision history therefore stays a
 * straight, append-only line -- rolling back is "revise with the old
 * content", never an edit or a delete of prior history.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { parseAgentConfig } from '@aziz/core';
import type { Command } from 'commander';

import { humanActor, openCompany } from '../company-store.js';
import { agentPaths, resolveAzizHome } from '../home.js';

/** Pad `value` to `width` columns. */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

/** Write `content` to `path` atomically: temp file in the same directory, then rename. */
async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmpPath = join(dirname(path), `.${Math.random().toString(16).slice(2)}.tmp`);
  await writeFile(tmpPath, content, { mode: 0o600 });
  await rename(tmpPath, path);
}

/** Register `aziz revise`, `aziz revisions` and `aziz rollback`. */
export function registerReviseCommands(program: Command): void {
  program
    .command('revise')
    .description("Enregistrer l'agent.yaml courant d'un agent comme nouvelle revision")
    .argument('<agent>', "nom de l'agent")
    .requiredOption('--comment <comment>', 'raison de cette revision')
    .action(async (agent: string, options: { comment: string }) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, agent);
      const yamlText = await readFile(paths.agentYaml, 'utf8');
      const actor = humanActor();

      const company = await openCompany(azizHome);
      try {
        const meta = await company.reviseConfig(
          actor,
          agent,
          yamlText,
          actor.name,
          options.comment,
        );
        console.log(`Revision enregistree : ${meta.id}`);
        console.log(`  agent    : ${meta.agent}`);
        console.log(`  auteur   : ${meta.author}`);
        console.log(`  commentaire : ${meta.comment}`);
      } finally {
        company.close();
      }
    });

  program
    .command('revisions')
    .description("Lister les revisions d'agent.yaml d'un agent, les plus recentes d'abord")
    .argument('<agent>', "nom de l'agent")
    .action(async (agent: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const revisions = company.listRevisions(agent);
        if (revisions.length === 0) {
          console.log(
            `Aucune revision pour "${agent}". Utilisez "aziz revise ${agent} --comment ...".`,
          );
          return;
        }
        for (const rev of revisions) {
          console.log(`${col(rev.id, 20)}${col(rev.ts, 26)}${col(rev.author, 14)}${rev.comment}`);
        }
      } finally {
        company.close();
      }
    });

  program
    .command('rollback')
    .description(
      "Restaurer l'agent.yaml d'un agent depuis une revision passee (ecriture atomique, " +
        're-enregistree comme nouvelle revision "rollback to <revId>")',
    )
    .argument('<agent>', "nom de l'agent")
    .argument('<revisionId>', 'id de la revision a restaurer')
    .action(async (agent: string, revisionId: string) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, agent);
      const actor = humanActor();

      const company = await openCompany(azizHome);
      try {
        const revision = company.getRevision(revisionId);
        if (revision === null) {
          throw new Error(`revision inconnue : ${revisionId}`);
        }
        if (revision.agent !== agent) {
          throw new Error(
            `la revision ${revisionId} appartient a l'agent "${revision.agent}", pas "${agent}"`,
          );
        }
        // Defense in depth: reviseConfig already refused to store an invalid
        // document, but never write to disk without validating again here --
        // a corrupted revisions table must never reach agent.yaml unchecked.
        parseAgentConfig(revision.yaml);

        // Append-only history FIRST, disk second. The revisions table and its
        // journal are the record of what was changed and by whom; writing
        // `agent.yaml` before recording the intent leaves a window where the
        // agent's live config no longer matches anything in the history — and
        // if the process dies in that window (or `reviseConfig` fails), the
        // change is on disk with nothing accounting for it. In the reverse
        // order the worst case is a recorded revision that was not applied,
        // which the next `aziz revisions` makes obvious and which a re-run of
        // the same rollback fixes.
        const meta = await company.reviseConfig(
          actor,
          agent,
          revision.yaml,
          actor.name,
          `rollback to ${revisionId}`,
        );

        await writeFileAtomic(paths.agentYaml, revision.yaml);

        console.log(`agent.yaml de "${agent}" restaure depuis la revision ${revisionId}.`);
        console.log(`Nouvelle revision enregistree : ${meta.id}`);
      } finally {
        company.close();
      }
    });
}
