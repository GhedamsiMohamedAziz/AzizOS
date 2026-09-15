/**
 * Construire `aziz-agent:dev` une fois par état des sources, jamais deux fois
 * à la fois.
 *
 * CE QUI A ÉTÉ MESURÉ. En suite complète, `agent-image.test.ts` échouait sur
 * `Hook timed out in 600000ms` — dix minutes entières passées dans son
 * `beforeAll`. La cause n'est pas Docker qui traîne : `deploy/docker/
 * agent.Dockerfile` fait `COPY . .` PUIS `pnpm install --frozen-lockfile` et
 * `pnpm build`. La moindre modification d'un fichier du dépôt invalide le
 * `COPY`, donc les deux couches suivantes aussi, et la construction refait un
 * `pnpm install` complet DEPUIS LE RÉSEAU — 529 paquets, observé dans le
 * journal de build. Sur une machine qui exécute en même temps les treize
 * autres fichiers de test (CPU et réseau partagés), cela dépasse les dix
 * minutes ; seule, la même construction rentre dans le budget. D'où « ça ne
 * casse qu'en suite complète ».
 *
 * DEUX GASPILLAGES, DEUX CORRECTIONS.
 *
 *  1. La MÊME étiquette était construite par DEUX fichiers de test
 *     (`agent-image.test.ts` sans condition, `container-backend.test.ts` deux
 *     fois si l'étiquette manquait), et vitest exécute les fichiers de test en
 *     parallèle : deux `docker build -t aziz-agent:dev` concurrents sur le même
 *     démon, qui se disputent le cache BuildKit. Un verrou de fichier réel,
 *     inter-processus (les workers vitest sont des processus distincts, un
 *     verrou en mémoire ne les verrait pas), n'en laisse passer qu'un.
 *
 *  2. Reconstruire quand RIEN n'a changé. La condition d'avant
 *     (`docker image inspect` : « l'étiquette existe ») était à la fois trop
 *     laxiste et trop stricte — elle acceptait une image d'un commit
 *     PRÉCÉDENT, et elle ne disait rien à `agent-image.test.ts`, qui
 *     reconstruisait à chaque fois. La condition est maintenant l'EMPREINTE
 *     des sources suivies par git : une construction exactement quand les
 *     sources changent, aucune sinon.
 *
 * CE QUI N'EST PAS AFFAIBLI. La construction reste la vraie, par le vrai
 * script, et l'image testée correspond désormais AUX SOURCES DU MOMENT — ce
 * que l'ancienne condition ne garantissait pas. Sauter une construction n'est
 * possible que si l'empreinte des sources ET l'identifiant de l'image
 * correspondent tous deux à ce que la dernière construction a produit.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireLock, LockHeldError, type HeldLock } from '@aziz/core';

import { DEFAULT_AGENT_IMAGE } from './container-backend.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** packages/azizd/src -> racine du dépôt. */
const REPO_ROOT = join(HERE, '..', '..', '..');
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts', 'build-agent-image.sh');

/**
 * L'étiquette que tout le monde construit et consomme. Reprise de la
 * production (`container-backend.ts`) plutôt que réécrite : deux littéraux
 * `'aziz-agent:dev'` pouvant diverger, c'est un test qui construit une image
 * que le code sous test n'utilise pas.
 */
export const AGENT_IMAGE_TAG = DEFAULT_AGENT_IMAGE;

/**
 * Verrou et marqueur vivent dans le répertoire temporaire du système, pas dans
 * le dépôt : ils sont partagés par tous les worktrees de la machine, qui
 * partagent aussi le démon Docker et donc l'étiquette.
 */
const LOCK_PATH = join(tmpdir(), 'aziz-agent-image-build.lock');
const STATE_PATH = join(tmpdir(), 'aziz-agent-image-build.state');

/** Une construction à froid prend des minutes ; attendre celle du voisin aussi. */
const ACQUIRE_TIMEOUT_MS = 15 * 60 * 1000;

/** Intervalle entre deux tentatives de prise, tant que le voisin construit. */
const ACQUIRE_POLL_MS = 500;

/**
 * Prendre le verrou de construction, en attendant celui qui le tient.
 *
 * Ce verrou est le seul du produit dont la contention est NORMALE et dont la
 * réponse correcte est d'attendre : deux workers vitest qui démarrent ensemble
 * veulent la même image, et le second doit prendre celle que le premier
 * construit, pas échouer. C'est pourquoi l'attente vit ici et non dans
 * `@aziz/core` — `acquireLock` répond « tenu », et c'est cet appelant-ci, le
 * seul concerné, qui décide que « tenu » veut dire « repasse dans une demi-
 * seconde ».
 *
 * Ce qui a disparu, c'est la PÉREMPTION par âge (15 min) et le
 * `clearIfStale()` qui l'appliquait : `acquireLock` tranche sur le détenteur
 * (pid ET heure de démarrage), donc un builder mort libère la place tout de
 * suite et un builder vivant garde la sienne même au bout d'une heure.
 */
async function acquireBuildLock(): Promise<HeldLock> {
  const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
  for (;;) {
    try {
      return await acquireLock(LOCK_PATH);
    } catch (error) {
      if (!(error instanceof LockHeldError)) throw error;
      if (Date.now() >= deadline) {
        throw new Error(
          `verrou de construction ${LOCK_PATH} toujours pris apres ${String(ACQUIRE_TIMEOUT_MS)} ms`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, ACQUIRE_POLL_MS));
    }
  }
}

/**
 * L'empreinte des sources que la construction consomme : tous les fichiers
 * SUIVIS par git, chemin et contenu.
 *
 * Les fichiers non suivis (`node_modules/`, `dist/`) sont dans le contexte de
 * build faute de `.dockerignore`, mais ils sont des PRODUITS : le Dockerfile
 * refait `pnpm install --frozen-lockfile` (depuis le lockfile, suivi) et
 * `pnpm build` par-dessus. Les inclure rendrait l'empreinte instable sans rien
 * ajouter. Coût mesuré : 0,4 s pour l'ensemble du dépôt.
 */
function trackedSourcesDigest(): string {
  const listing = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = listing.split('\0').filter((name) => name !== '');
  files.sort();
  const digest = createHash('sha256');
  for (const file of files) {
    digest.update(file);
    digest.update('\0');
    try {
      digest.update(
        createHash('sha256')
          .update(readFileSync(join(REPO_ROOT, file)))
          .digest(),
      );
    } catch {
      // Suivi mais absent du disque (suppression non commitée) : l'ABSENCE
      // fait partie de l'état, et elle doit changer l'empreinte.
      digest.update('absent');
    }
  }
  return digest.digest('hex');
}

/** L'identifiant de l'image portant l'étiquette, ou `null` si elle n'existe pas. */
function currentImageId(): string | null {
  try {
    return execFileSync('docker', ['image', 'inspect', AGENT_IMAGE_TAG, '--format', '{{.Id}}'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function readState(): { digest: string; imageId: string } | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    const { digest, imageId } = parsed as { digest?: unknown; imageId?: unknown };
    if (typeof digest === 'string' && typeof imageId === 'string') return { digest, imageId };
    return null;
  } catch {
    return null;
  }
}

/**
 * Garantir que `aziz-agent:dev` correspond aux sources suivies actuelles,
 * en construisant si — et seulement si — ce n'est pas déjà le cas, et jamais
 * en même temps qu'une autre construction sur la même machine.
 *
 * @returns `true` si une construction a réellement eu lieu.
 */
export async function ensureAgentImage(): Promise<boolean> {
  const lock = await acquireBuildLock();
  try {
    // Tout se décide SOUS le verrou : l'ancien `docker image inspect` en dehors
    // était un TOCTOU, il pouvait voir l'étiquette d'un run precedent pendant
    // qu'une autre construction était en train de la remplacer.
    const digest = trackedSourcesDigest();
    const state = readState();
    const imageId = currentImageId();
    if (
      imageId !== null &&
      state !== null &&
      state.digest === digest &&
      state.imageId === imageId
    ) {
      return false;
    }
    execFileSync(BUILD_SCRIPT, { stdio: 'inherit' });
    const built = currentImageId();
    if (built === null) throw new Error(`${AGENT_IMAGE_TAG} absente apres la construction`);
    writeFileSync(STATE_PATH, JSON.stringify({ digest, imageId: built }), 'utf8');
    return true;
  } finally {
    await lock.release();
  }
}
