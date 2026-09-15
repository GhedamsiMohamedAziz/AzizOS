/**
 * Le verrou par fichier — une seule implémentation pour tout le produit.
 *
 * Ce module existe parce que « verrou par fichier » avait été réécrit cinq
 * fois, chaque fois avec une notion de propriété différente et donc une notion
 * d'orphelin différente :
 *
 * - `deploy.lock` : un RÉPERTOIRE créé par `mkdir`, dont l'orphelin était
 *   décidé par l'ÂGE (60 s), avec toute une danse de `rename` pour éviter que
 *   deux réclamants gagnent en même temps (M11) ;
 * - `dashboard.lock` : un répertoire + un fichier `pid` dedans, sans âge (« un
 *   dashboard tourne légitimement des jours »), donc un orphelin décidé par
 *   `kill(pid, 0)` seul ;
 * - `watch.pid` : un fichier `O_EXCL|O_NOFOLLOW` contenant un entier nu,
 *   orphelin décidé par `kill(pid, 0)` ;
 * - `host.pid` : un fichier contenant un entier nu, sans exclusion du tout —
 *   la propriété se prouvait en comparant l'entier à son propre pid ;
 * - le verrou de build d'image d'`azizd` : un `openSync(..., 'wx')` synchrone
 *   dans `os.tmpdir()`, orphelin décidé par `kill(pid, 0)` **et** un âge.
 *
 * La cause racine commune est que **le pid ne prouve rien**. Un pid est
 * réattribué : entre le moment où un détenteur meurt et celui où un candidat
 * regarde, le système peut avoir donné ce numéro à un processus sans rapport.
 * `kill(pid, 0)` répond alors « vivant » pour un verrou qui n'a plus de
 * détenteur, et le verrou se bloque pour toujours. C'est exactement le trou que
 * les péremptions par âge bouchaient de biais : elles ne disaient pas « le
 * détenteur est mort », elles disaient « ça fait longtemps », ce qui est une
 * autre affirmation, fausse pour un dashboard qui tourne trois jours et vraie
 * trop tard pour un déploiement qui a planté en deux secondes.
 *
 * ## Ce qui prouve la propriété
 *
 * Le couple `(pid, heure de démarrage du processus)`. L'heure de démarrage est
 * fixée par le noyau à l'`exec` et ne change jamais ; deux processus successifs
 * portant le même numéro ne peuvent pas avoir démarré à la même seconde sauf
 * coïncidence à la seconde près, et un pid réattribué est nécessairement plus
 * JEUNE que le verrou qu'il prétendrait détenir. Un verrou est donc **vivant**
 * si son pid existe **et** que l'heure de démarrage réelle de ce pid
 * correspond à celle inscrite dans le verrou (à {@link LOCK_START_TOLERANCE_MS}
 * près, voir {@link processStartedAt} pour la raison de cette tolérance) ;
 * sinon il est **orphelin**, réattribution de pid comprise.
 *
 * ## Le format
 *
 * Un fichier JSON d'une ligne, écrit en `O_NOFOLLOW` (M15) :
 *
 * ```json
 * { "version": 1, "pid": 4242, "startedAt": "2026-09-10T11:19:01.000Z", "token": "…" }
 * ```
 *
 * `token` est un UUID tiré à la prise du verrou. Il n'a rien d'un secret : il
 * répond à une question que `pid` ne sait pas trancher, « ce fichier est-il
 * TOUJOURS celui que j'ai écrit ? ». {@link releaseLock} n'efface que si le
 * jeton correspond, de sorte qu'un détenteur qui s'arrête tard n'efface jamais
 * le verrou d'un successeur (l'incident que `clearPidFileIfOwnedBySelf`
 * traitait à la main dans `agent-host/src/main.ts`).
 *
 * ## Migration
 *
 * Un fichier contenant un ENTIER NU (l'ancien `watch.pid` / `host.pid`) est
 * encore lu, comme `{ pid, startedAt: null }` : vivant si le pid existe, sans
 * la preuve d'heure de démarrage. C'est une tolérance de LECTURE, limitée à une
 * version : rien n'écrit plus ce format, et {@link readLock} le signale à son
 * appelant (`legacy: true`). C'est `aziz watch` qui en tire l'événement
 * `lock.legacy_format` — le superviseur voit TOUS les verrous à chaque tour et
 * possède déjà un journal dont il est l'unique écrivain, alors que `@aziz/core`
 * ne sait ni à quel `$AZIZ_HOME` ni à quel agent un chemin appartient.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { platform } from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Version du format écrite dans chaque verrou. */
export const LOCK_FORMAT_VERSION = 1;

/**
 * Écart toléré entre l'heure de démarrage inscrite dans un verrou et celle que
 * le système rapporte pour son pid.
 *
 * Les deux sources d'heure de démarrage disponibles ne portent pas la même
 * précision : `ps -o lstart=` (macOS et Linux) ne rapporte que des SECONDES
 * entières, et `/proc/<pid>/stat` rapporte des tops d'horloge depuis le
 * démarrage, qu'il faut additionner à `btime` — lui aussi une seconde entière.
 * Deux secondes couvrent l'arrondi de chacune des deux et leur composition,
 * sans jamais couvrir un pid réattribué : pour qu'une réattribution passe, il
 * faudrait que le système redonne le même numéro dans les deux secondes qui
 * suivent la mort du détenteur ET qu'il ait fait le tour complet de l'espace
 * des pids entre-temps.
 */
export const LOCK_START_TOLERANCE_MS = 2000;

/** Le contenu d'un fichier de verrou. */
export interface LockRecord {
  version: number;
  pid: number;
  /**
   * Heure de démarrage réelle du processus détenteur, ISO-8601 à la seconde.
   * `null` pour un verrou au format hérité (entier nu), qui ne la portait pas.
   */
  startedAt: string | null;
  /** Jeton de propriété, exigé par {@link releaseLock}. `''` pour l'hérité. */
  token: string;
}

/** Ce que {@link readLock} rapporte d'un verrou présent sur le disque. */
export interface LockState {
  record: LockRecord;
  /** Le détenteur inscrit est-il vraiment en vie (pid ET heure de démarrage) ? */
  alive: boolean;
  /** Le fichier portait-il l'ancien format (entier nu) ? */
  legacy: boolean;
}

/** Un verrou tenu par ce processus, rendu par {@link acquireLock} / {@link writeLock}. */
export interface HeldLock {
  readonly path: string;
  readonly token: string;
  /** Efface le verrou s'il porte encore {@link HeldLock.token}. Idempotent. */
  release(): Promise<void>;
}

/**
 * Levée par {@link acquireLock} quand le verrou est tenu par un détenteur
 * VIVANT. Chaque appelant la traduit dans son propre vocabulaire
 * (`DeployInProgressError`, `DashboardAlreadyRunningError`,
 * `WatchAlreadyRunningError`) : le module ne connaît pas leurs contrats.
 */
export class LockHeldError extends Error {
  readonly path: string;
  /** Pid du détenteur vivant, ou `null` quand le verrou est illisible. */
  readonly pid: number | null;
  constructor(path: string, pid: number | null) {
    super(
      pid !== null
        ? `verrou ${path} deja tenu par le pid ${String(pid)}`
        : `verrou ${path} deja tenu (contenu illisible)`,
    );
    this.name = 'LockHeldError';
    this.path = path;
    this.pid = pid;
  }
}

/** `kill(pid, 0)` : le pid existe-t-il ? `EPERM` compte comme « existe ». */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Millisecondes epoch arrondies à la seconde, en ISO-8601. */
function isoSecond(epochMs: number): string {
  return new Date(Math.round(epochMs / 1000) * 1000).toISOString();
}

/**
 * `btime` de `/proc/stat` : la date epoch du démarrage de la machine, en
 * secondes. Mise en cache pour la vie du processus — un noyau ne redémarre pas
 * sous nos pieds.
 */
let bootEpochSeconds: number | null | undefined;
async function linuxBootEpochSeconds(): Promise<number | null> {
  if (bootEpochSeconds !== undefined) return bootEpochSeconds;
  try {
    const stat = await readFile('/proc/stat', 'utf8');
    const match = /^btime\s+(\d+)$/m.exec(stat);
    bootEpochSeconds = match === null ? null : Number(match[1]);
  } catch {
    bootEpochSeconds = null;
  }
  return bootEpochSeconds;
}

/**
 * `USER_HZ`, l'unité des tops d'horloge que `/proc/<pid>/stat` expose à
 * l'espace utilisateur. Vaut 100 sur Linux quelle que soit la `CONFIG_HZ` du
 * noyau : c'est une constante d'ABI, pas un réglage.
 */
const LINUX_USER_HZ = 100;

/** Heure de démarrage d'un pid via `/proc/<pid>/stat`, sans lancer de processus. */
async function startedAtFromProc(pid: number): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
  } catch {
    return null;
  }
  // Le champ 2 (`comm`) est entre parenthèses et peut contenir des espaces ET
  // des parenthèses : on repart donc de la DERNIÈRE `)`. Les champs qui la
  // suivent commencent au champ 3, donc `starttime` (champ 22) est à l'indice
  // 19.
  const closing = raw.lastIndexOf(')');
  if (closing === -1) return null;
  const fields = raw
    .slice(closing + 1)
    .trim()
    .split(/\s+/);
  const ticks = Number(fields[19]);
  if (!Number.isFinite(ticks)) return null;
  const boot = await linuxBootEpochSeconds();
  if (boot === null) return null;
  return isoSecond((boot + ticks / LINUX_USER_HZ) * 1000);
}

/** Heure de démarrage d'un pid via `ps -o lstart=` (le seul chemin sur macOS). */
async function startedAtFromPs(pid: number): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)]));
  } catch {
    // `ps` sort en code 1 quand le pid n'existe pas : c'est la réponse, pas une
    // panne.
    return null;
  }
  const text = stdout.trim();
  if (text === '') return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return isoSecond(parsed.getTime());
}

/**
 * L'heure de démarrage réelle du processus `pid`, ISO-8601 à la seconde, ou
 * `null` s'il n'existe pas (ou si le système refuse de la dire).
 *
 * Deux chemins, un par système, parce qu'il n'existe pas de source portable :
 *
 * - Linux : `/proc/<pid>/stat`, un simple `read`. C'est le chemin qui compte
 *   pour la charge, parce que {@link readLock} est appelé par des routes HTTP
 *   du dashboard, plusieurs fois par requête (une par agent).
 * - macOS : `ps -o lstart= -p <pid>`, qui coûte un `fork`+`exec`. Il n'est
 *   atteint que pour un verrou dont le pid RÉPOND DÉJÀ à `kill(pid, 0)` (voir
 *   {@link isLockAlive}), donc au plus une fois par hôte vivant.
 *
 * Les deux normalisent vers la même échelle — une date murale à la seconde —
 * pour que le format du verrou ne dépende pas du système qui l'a écrit.
 */
export async function processStartedAt(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'linux') {
    const fromProc = await startedAtFromProc(pid);
    if (fromProc !== null) return fromProc;
    // Un conteneur monté sans `/proc` (ou un pid d'un autre espace de noms) :
    // `ps` reste la réponse correcte quand elle est disponible.
    return startedAtFromPs(pid);
  }
  return startedAtFromPs(pid);
}

/** Le détenteur inscrit dans `record` est-il vraiment en vie ? */
async function isLockAlive(record: LockRecord): Promise<boolean> {
  if (!processAlive(record.pid)) return false;
  if (record.startedAt === null) {
    // Format hérité : le pid est tout ce dont on dispose. Accepté pendant une
    // version, avec le trou de réattribution que le nouveau format ferme.
    return true;
  }
  const actual = await processStartedAt(record.pid);
  if (actual === null) return false;
  return Math.abs(Date.parse(actual) - Date.parse(record.startedAt)) <= LOCK_START_TOLERANCE_MS;
}

/** Le contenu d'un fichier de verrou, ou `null` s'il est illisible. */
function parseLockContent(raw: string): { record: LockRecord; legacy: boolean } | null {
  const text = raw.trim();
  if (text === '') return null;

  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    if (pid <= 0) return null;
    return { record: { version: 0, pid, startedAt: null, token: '' }, legacy: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const candidate = parsed as Partial<LockRecord>;
  if (typeof candidate.pid !== 'number' || !Number.isInteger(candidate.pid) || candidate.pid <= 0) {
    return null;
  }
  const startedAt =
    typeof candidate.startedAt === 'string' && candidate.startedAt !== ''
      ? candidate.startedAt
      : null;
  return {
    record: {
      version: typeof candidate.version === 'number' ? candidate.version : LOCK_FORMAT_VERSION,
      pid: candidate.pid,
      startedAt,
      token: typeof candidate.token === 'string' ? candidate.token : '',
    },
    legacy: false,
  };
}

/**
 * Lire un verrou : son contenu, s'il est vivant, et s'il portait l'ancien
 * format. `null` quand le fichier n'existe pas ou n'est pas déchiffrable.
 *
 * C'est LA fonction de lecture : plus aucun appelant ne refait
 * `parseInt(readFile(...))`, précisément parce que c'est cet éparpillement qui
 * avait laissé cinq notions de « vivant » diverger.
 */
export async function readLock(path: string): Promise<LockState | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseLockContent(raw);
  if (parsed === null) return null;
  return { record: parsed.record, alive: await isLockAlive(parsed.record), legacy: parsed.legacy };
}

/**
 * La projection de {@link readLock} dont vivent presque tous ses lecteurs :
 * « ce verrou a-t-il un détenteur vivant, et lequel ? ».
 *
 * C'est la forme qu'`aziz status`, `aziz watch`, `aziz deploy`, `aziz restart`,
 * la restauration de sauvegarde et cinq routes du dashboard demandaient chacun
 * à leur copie locale d'`isHostAlive`/`hostAlive` — deux copies qui avaient
 * déjà divergé (celle du dashboard perdait le pid périmé, celle du CLI le
 * gardait pour l'afficher). Une seule ici, sur laquelle toutes reposent.
 *
 * Le pid survit à `alive: false` : un `aziz status` doit pouvoir dire « arrêté
 * (pid périmé : 4242) », ce que `null` ne permet pas.
 */
export async function lockLiveness(path: string): Promise<{ alive: boolean; pid: number | null }> {
  const state = await readLock(path);
  if (state === null) return { alive: false, pid: null };
  return { alive: state.alive, pid: state.record.pid };
}

/**
 * Ouvrir `path` en création exclusive avec `O_NOFOLLOW` (M15). L'attaquant visé
 * est l'agent lui-même, du même UID que le processus qui écrit : un lien
 * symbolique déposé à la place du verrou ferait écrire l'hôte, le superviseur
 * ou le dashboard dans un fichier arbitraire de l'utilisateur (`~/.zshrc`, un
 * `LaunchAgents/*.plist`). `O_NOFOLLOW` fait échouer l'`open` en `ELOOP` avant
 * le moindre octet écrit.
 */
async function createLockFile(path: string): Promise<FileHandle> {
  return open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
}

/**
 * L'heure de démarrage de CE processus, calculée une fois.
 *
 * Elle est fixée par le noyau à l'`exec` et ne change jamais, alors que la lire
 * coûte un `fork`+`exec` de `ps` sur macOS — et elle est demandée à chaque
 * prise de verrou comme à chaque temporaire fabriqué.
 */
let ownStartedAtCache: string | null | undefined;
async function ownStartedAt(): Promise<string | null> {
  if (ownStartedAtCache === undefined) ownStartedAtCache = await processStartedAt(process.pid);
  return ownStartedAtCache;
}

/**
 * Le nom d'un temporaire de `path` : `<verrou>.<new|orphan>.<identité>.<uuid>`.
 *
 * L'identité est celle du processus qui FABRIQUE le temporaire — pas celle du
 * détenteur que le verrou désigne, qui peut être un autre pid ({@link writeLock})
 * —, et elle a la MÊME forme que la propriété d'un verrou,
 * `<pid>-<secondes epoch du démarrage>`, pour que
 * {@link sweepStaleTemporaries} tranche « ce temporaire a-t-il encore un
 * propriétaire ? » avec la preuve du module et non avec un `kill(pid, 0)` qu'un
 * pid réattribué trompe. Le `-x` couvre le cas où le système refuse de dire
 * l'heure de démarrage : le temporaire est alors jugé sur son seul pid, comme
 * un verrou au format hérité, donc plutôt conservé que balayé.
 */
async function temporaryPath(path: string, kind: 'new' | 'orphan'): Promise<string> {
  const startedAt = await ownStartedAt();
  const started = startedAt === null ? 'x' : String(Math.round(Date.parse(startedAt) / 1000));
  return `${path}.${kind}.${String(process.pid)}-${started}.${randomUUID()}`;
}

/** Le suffixe qu'{@link temporaryPath} produit, relu à l'envers. */
const TEMPORARY_SUFFIX = /^\.(?:new|orphan)\.(\d+)-(\d+|x)\.[0-9a-f-]{36}$/;

/**
 * Effacer les temporaires de CE verrou dont le fabricant n'existe plus.
 *
 * `publishLock` et `reclaimOrphan` retirent chacun le leur dans un `finally`,
 * donc un temporaire ne survit qu'à un processus tué entre deux appels système
 * — un `SIGKILL`, une machine qui s'éteint. Rien ne les ramassait ensuite : ils
 * s'accumulaient dans `state/` jusqu'à un `rm` manuel, et la sauvegarde devait
 * apprendre à les ignorer (`inventory.ts`, `LOCK_DEBRIS`) faute de savoir les
 * faire disparaître.
 *
 * Le balayage est celui du verrou qu'on prend, JAMAIS un balayage global du
 * répertoire : un temporaire appartient à un verrou, et effacer ceux d'un
 * voisin reviendrait à décider pour un autre concept. Il est aussi borné par la
 * preuve de propriété du module — un temporaire dont le fabricant est vivant
 * est en train d'être publié à cet instant, et l'effacer ferait échouer son
 * `link()` en `ENOENT`, c'est-à-dire casserait la prise de verrou d'un rival
 * légitime.
 *
 * Un échec de lecture ou d'effacement ne fait rien échouer : le balayage est un
 * entretien, pas une condition de la prise de verrou.
 */
async function sweepStaleTemporaries(path: string): Promise<void> {
  const directory = dirname(path);
  const base = basename(path);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(base)) continue;
    const match = TEMPORARY_SUFFIX.exec(name.slice(base.length));
    if (match === null) continue;
    const startedAtSeconds = match[2];
    const maker: LockRecord = {
      version: LOCK_FORMAT_VERSION,
      pid: Number(match[1]),
      startedAt:
        startedAtSeconds === 'x' || startedAtSeconds === undefined
          ? null
          : new Date(Number(startedAtSeconds) * 1000).toISOString(),
      token: '',
    };
    if (await isLockAlive(maker)) continue;
    await rm(join(directory, name), { force: true }).catch(() => undefined);
  }
}

/**
 * Publier `record` à `path`, CONTENU COMPRIS, en une seule opération atomique.
 *
 * Ce détour par un fichier temporaire n'est pas une précaution : c'est ce qui
 * rend le verrou lisible par un rival. Un `open(O_CREAT|O_EXCL)` suivi d'un
 * `write` publie le CHEMIN avant son CONTENU : entre les deux, le fichier
 * existe et il est vide. Un vide n'est ni un détenteur vivant ni un format
 * connu, donc il tombe dans le chemin « orphelin » — un rival réclamerait le
 * verrou que le gagnant vient tout juste de prendre, et un simple lecteur
 * (`aziz status`, la supervision du dashboard) déclarerait mort un hôte bien
 * vivant.
 *
 * La fenêtre dure quelques microsecondes, et c'est exactement pourquoi elle est
 * fermée par construction plutôt que par un essai supplémentaire : un verrou
 * dont la justesse dépend de la largeur d'une fenêtre n'est pas un verrou. Le
 * test de course prouve l'exclusion mutuelle ; l'atomicité, elle, se prouve par
 * les primitives employées, POSIX garantissant `link` et `rename` atomiques.
 *
 * Le contenu est donc écrit dans un fichier temporaire du MÊME répertoire (donc
 * du même système de fichiers), puis rattaché au chemin du verrou :
 *
 * - `link()` pour une prise exclusive : atomique, et il échoue en `EEXIST` si
 *   quelque chose est déjà là. C'est lui, désormais, l'opération qui décide de
 *   la propriété ;
 * - `rename()` pour une déclaration ({@link writeLock}), qui remplace ce qui est
 *   là — atomiquement là aussi, donc sans jamais exposer un verrou tronqué.
 */
async function publishLock(path: string, record: LockRecord, exclusive: boolean): Promise<void> {
  const tempPath = await temporaryPath(path, 'new');
  const handle = await createLockFile(tempPath);
  try {
    await handle.writeFile(renderLock(record));
  } finally {
    await handle.close();
  }
  try {
    if (exclusive) {
      await link(tempPath, path);
    } else {
      await rename(tempPath, path);
    }
  } finally {
    // Après `link`, le temporaire a fait son office ; après `rename` il n'existe
    // plus ; après un échec il ne doit rien laisser derrière lui.
    await rm(tempPath, { force: true });
  }
}

/**
 * `O_NOFOLLOW` ne suffit pas quand `O_EXCL` est là aussi : sur une cible qui
 * EST un lien symbolique, le noyau répond `EEXIST` (« un chemin est déjà là »)
 * sans jamais avoir à suivre le lien, et cet `EEXIST` tomberait dans le chemin
 * de réclamation d'orphelin — qui effacerait silencieusement le lien de
 * l'attaquant au lieu d'échouer bruyamment. Un lien est donc détecté
 * explicitement par `lstat` AVANT toute tentative, et rapporté comme l'`ELOOP`
 * qu'un `O_NOFOLLOW` seul aurait produit.
 */
async function refuseSymlink(path: string): Promise<void> {
  const link = await lstat(path).catch(() => null);
  if (link?.isSymbolicLink() !== true) return;
  const error = new Error(
    `ELOOP: symbolic link non supporte, open '${path}'`,
  ) as NodeJS.ErrnoException;
  error.code = 'ELOOP';
  throw error;
}

/** Sérialiser un enregistrement de verrou, une ligne, terminée par un saut de ligne. */
function renderLock(record: LockRecord): string {
  return `${JSON.stringify(record)}\n`;
}

function heldLock(path: string, token: string): HeldLock {
  return { path, token, release: () => releaseLock(path, token).then(() => undefined) };
}

/**
 * Réclamer un verrou ORPHELIN de façon atomique.
 *
 * Le `rename` est ce qui départage : de deux réclamants qui ont observé le
 * MÊME verrou orphelin, un seul peut renommer le chemin source — le perdant
 * échoue en `ENOENT` parce que le gagnant l'a déjà déplacé. C'est la propriété
 * que `rm` puis re-création n'a pas, et le défaut (M11) que `deploy.lock`
 * corrigeait à la main pour lui seul.
 *
 * @returns `true` si ce processus a gagné la réclamation.
 */
async function reclaimOrphan(path: string): Promise<boolean> {
  const orphanPath = await temporaryPath(path, 'orphan');
  try {
    await rename(path, orphanPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  await rm(orphanPath, { force: true });
  return true;
}

/**
 * Prendre `path` en exclusion mutuelle, ou échouer.
 *
 * La PUBLICATION du fichier — contenu compris, voir {@link publishLock} — est
 * l'opération qui décide de la propriété : il n'y a pas de « vérifier puis
 * écrire » à parenthéser, donc pas de fenêtre entre les deux (M12). Un verrou
 * déjà là est soit tenu par un détenteur vivant — {@link LockHeldError} —, soit
 * orphelin, auquel cas il est réclamé atomiquement (voir
 * {@link reclaimOrphan}) et la publication est retentée.
 *
 * @throws {LockHeldError} quand un détenteur vivant le tient.
 * @throws {NodeJS.ErrnoException} `ELOOP` quand `path` est un lien symbolique.
 */
export async function acquireLock(path: string): Promise<HeldLock> {
  // Prendre le verrou est le moment où l'on regarde déjà ce répertoire, et le
  // seul moment où l'on sait de quel verrou on parle : voir
  // {@link sweepStaleTemporaries}.
  await sweepStaleTemporaries(path);

  for (;;) {
    await refuseSymlink(path);

    const token = randomUUID();
    const startedAt = await ownStartedAt();
    try {
      await publishLock(
        path,
        { version: LOCK_FORMAT_VERSION, pid: process.pid, startedAt, token },
        true,
      );
      return heldLock(path, token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const state = await readLock(path);
    if (state !== null && state.alive) {
      throw new LockHeldError(path, state.record.pid);
    }
    // Orphelin (détenteur mort, pid réattribué, ou contenu illisible) : le
    // réclamer atomiquement. Si un rival gagne cette réclamation, la boucle
    // repasse par `O_EXCL` et le verdict sera le sien.
    if (!(await reclaimOrphan(path))) {
      const rival = await readLock(path);
      if (rival !== null && rival.alive) {
        throw new LockHeldError(path, rival.record.pid);
      }
    }
  }
}

/**
 * Écrire `path` comme verrou de `pid`, sans exclusion mutuelle.
 *
 * C'est la forme dont `host.pid` a besoin, et elle est distincte d'une prise de
 * verrou : `deployLocal` écrit le verrou de l'hôte qu'il vient de lancer (un
 * AUTRE pid que le sien) alors qu'il tient déjà `deploy.lock`, qui est
 * l'exclusion mutuelle ; puis l'hôte lui-même réécrit le fichier à son nom, avec
 * SON jeton, pour pouvoir l'effacer en partant. Ce n'est donc pas « prendre »
 * mais « déclarer », et le faire passer par `O_EXCL` reviendrait à inventer une
 * contention là où il n'y en a pas.
 */
export async function writeLock(path: string, pid: number): Promise<HeldLock> {
  await refuseSymlink(path);
  const token = randomUUID();
  const startedAt = await processStartedAt(pid);
  await publishLock(path, { version: LOCK_FORMAT_VERSION, pid, startedAt, token }, false);
  return heldLock(path, token);
}

/**
 * Effacer `path` — mais SEULEMENT s'il porte encore `token`.
 *
 * La condition est le fond du problème que `clearPidFileIfOwnedBySelf`
 * traitait : un détenteur qui s'arrête tard ne doit pas effacer le verrou d'un
 * successeur. Comparer les pids ne suffisait pas (deux hôtes successifs peuvent
 * porter le même numéro) ; le jeton, lui, est propre à une prise.
 *
 * @returns `true` si le verrou a été effacé, `false` s'il appartient à
 *   quelqu'un d'autre ou n'existe plus.
 */
export async function releaseLock(path: string, token: string): Promise<boolean> {
  const state = await readLock(path);
  if (state === null) return false;
  if (state.record.token !== token || token === '') return false;
  await rm(path, { force: true });
  return true;
}

/**
 * Tenir `path` pendant `body`, et le relâcher quoi qu'il arrive.
 *
 * @throws {LockHeldError} quand le verrou est tenu par un détenteur vivant.
 */
export async function withLock<T>(path: string, body: (lock: HeldLock) => Promise<T>): Promise<T> {
  const lock = await acquireLock(path);
  try {
    return await body(lock);
  } finally {
    await lock.release();
  }
}
