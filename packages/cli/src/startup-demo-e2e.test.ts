/**
 * Phase 5, lot E — LE critere de fin du gate « 3 agents », execute.
 *
 * Ce fichier ne re-teste rien : il LANCE `examples/startup-team/demo.mjs` comme
 * un humain le lancerait, en process fils reel, et fait de son code de sortie
 * le verdict. Une execution verte est la preuve du critere de phase :
 *
 *   demande -> analyse (robin) -> tache assignee par l'humain -> PR (sam)
 *   -> cout rapporte, sous le plafond de 3 $
 *
 * ## Pourquoi la demo porte ses propres assertions
 *
 * Les verifications vivent DANS la demo (schema de `analysis.md` par
 * expression reguliere, PR reelle relue par `gh`, `aziz cost` sous plafond,
 * `verify()` des journaux) et pas ici. C'est deliberé : la demo doit etre
 * rouge quand un humain la lance a la main, pas seulement sous vitest. Un test
 * qui re-implementerait ces controles aurait deux verites qui peuvent diverger,
 * et la plus faible des deux serait celle que l'operateur voit.
 *
 * Ce que ce test ajoute, c'est le gating, le budget de temps, et la lecture du
 * compte rendu : il exige de voir dans la sortie les preuves nommees par le
 * plan, pour qu'un `exit 0` obtenu sans avoir rien fait ne puisse pas passer.
 *
 * ## Cout et serialisation
 *
 * La demo depense de vraies sessions sur l'abonnement partage et s'arrete dur
 * a 3 $. Elle appartient donc au projet vitest `claude-serial`
 * (`fileParallelism: false`, cf. `vitest.config.ts`) : une seule session
 * `claude` a la fois sur le compte, jamais deux suites en concurrence.
 *
 * ## Gating
 *
 * `claude` (les sessions sont reelles), `gh` authentifie (la PR est reelle) et
 * `git`. Absent l'un des trois, la suite est sautee BRUYAMMENT — aucun
 * substitut n'est fabrique ([[aziz-no-mocks]]).
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEMO = fileURLToPath(new URL('../../../examples/startup-team/demo.mjs', import.meta.url));

function binaryWorks(binary: string, args: string[]): boolean {
  try {
    execFileSync(binary, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_CLAUDE = binaryWorks('claude', ['--version']);
const HAS_GH = binaryWorks('gh', ['auth', 'token']);
const HAS_GIT = binaryWorks('git', ['--version']);
const GATED = !HAS_CLAUDE || !HAS_GH || !HAS_GIT;

if (GATED) {
  const missing = [
    HAS_CLAUDE ? null : '`claude` (sessions reelles sur abonnement)',
    HAS_GH ? null : '`gh` authentifie (PR reelle ; gh auth login)',
    HAS_GIT ? null : '`git`',
  ].filter((entry): entry is string => entry !== null);
  console.warn(
    `[startup-demo-e2e.test] SKIPPED (loud): il manque ${missing.join(', ')}. ` +
      "Aucun mock n'est substitue : sans ces outils, le gate a 3 agents n'est pas prouve.",
  );
}

/**
 * Large et volontairement au-dessus du plafond interne de la demo (25 min) :
 * la demo doit rendre SON verdict (« DELAI DEPASSE », avec ou sans throttling
 * nomme) plutot que d'etre tuee par vitest, qui ne dirait rien d'utile.
 */
const SUITE_TIMEOUT_MS = 40 * 60 * 1000;

describe.skipIf(GATED)('la demo « gate 3 agents » (phase 5, lot E)', () => {
  it(
    'tourne de bout en bout : analyse validee, PR reelle, cout sous plafond',
    async () => {
      // Les paquets doivent etre construits : la demo lance le binaire `aziz`
      // et importe les `dist/` de core et agent-host pour verifier les
      // journaux. Construire ici plutot que d'echouer permet de lancer la
      // suite seule sur une machine fraiche.
      if (!existsSync(`${REPO_ROOT}packages/cli/dist/main.js`)) {
        execFileSync('pnpm', ['build'], { cwd: REPO_ROOT, stdio: 'inherit' });
      }

      let stdout: string;
      let stderr: string;
      let code = 0;
      try {
        const result = await execFileAsync(process.execPath, [DEMO], {
          encoding: 'utf8',
          cwd: REPO_ROOT,
          env: process.env,
          maxBuffer: 64 * 1024 * 1024,
          timeout: SUITE_TIMEOUT_MS - 60_000,
        });
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; code?: number };
        stdout = failure.stdout ?? '';
        stderr = failure.stderr ?? '';
        code = failure.code ?? 1;
      }

      const output = `${stdout}\n${stderr}`;
      // La sortie complete accompagne TOUTE assertion rouge : un echec de la
      // demo se diagnostique dans son deroule, pas dans un booleen.
      expect(code, `la demo est sortie ${String(code)} :\n${output}`).toBe(0);

      // Le verdict que la demo n'imprime qu'apres avoir passe ses quatre
      // verifications. Sans lui, un `exit 0` ne prouve rien.
      expect(output, output).toContain('DEMO VERTE');

      // Les preuves nommees par le plan, chacune produite par une verification
      // distincte de la demo. Les exiger ici empeche qu'un futur remaniement
      // en retire une en silence tout en gardant la demo verte.
      expect(output, output).toContain("4/4 sections, dans l'ordre, non vides");
      expect(output, output).toMatch(/PR #\d+ sur \S+ : https:\/\/github\.com\//u);
      expect(output, output).toMatch(/cout : \d+\.\d+ \$ au grand livre/u);
      expect(output, output).toMatch(/journal de sam : verify\(\) intact/u);
      expect(output, output).toMatch(/journal de robin : verify\(\) intact/u);
      expect(output, output).toMatch(/journal de casey : verify\(\) intact/u);

      // Le nettoyage fait partie du contrat : le depot de test doit finir dans
      // l'etat ou il a commence.
      expect(output, output).toMatch(/nettoyage : (PR #\d+ fermee|branche \S+ supprimee)/u);

      // Le verdict `rate_limited` du lot 2 est TOUJOURS rapporte, qu'il y ait
      // eu throttling ou non : c'est ce qui le rend lisible plutot que
      // devinable.
      expect(output, output).toMatch(/session\.rate_limited : (aucune|\d+ occurrence)/u);
    },
    SUITE_TIMEOUT_MS,
  );
});
