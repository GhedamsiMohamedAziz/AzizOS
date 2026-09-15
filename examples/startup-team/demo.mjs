#!/usr/bin/env node
/**
 * Phase 5 — LA DEMO « gate 3 agents », de bout en bout, pour de vrai.
 *
 * Ce script EST le critere de fin du gate (docs/plans/phase-5.md) : une
 * execution verte est la preuve, pas un rapport ecrit a la main. Il orchestre
 * la chaine complete du plan :
 *
 *   demande -> analyse (robin) -> tache assignee (l'humain) -> PR (sam)
 *   -> cout rapporte
 *
 * ## Ce qui n'est PAS simule
 *
 * Rien. Aucun mock ([[aziz-no-mocks]]). Le binaire `aziz` reel est lance en
 * process fils, les hotes sont de vrais `agent-host` detaches (`aziz deploy
 * --local`), les sessions sont de vraies sessions `claude` sur l'abonnement
 * partage, la company est la vraie SQLite, le depot GitHub est reel et la PR
 * est une vraie PR — refermee, avec sa branche, a la fin.
 *
 * ## Le point de controle humain
 *
 * La tache (b) de sam n'est creee et rendue `ready` qu'APRES que l'artefact de
 * robin a ete produit ET valide. C'est deliberé : `task_assign` entre agents
 * est refuse par la gouvernance (plan, « Ecarte et pourquoi »), donc c'est
 * l'humain — ici, ce script, lance par un humain — qui assigne. La chaine
 * reste entiere, elle passe par une jonction humaine.
 *
 * C'est aussi ce qui fait passer l'analyse d'un agent a l'autre : un agent ne
 * peut PAS lire le repertoire d'un collegue (`resolveForeignAgentDirs` en fait
 * une regle `deny` non negociable). Le porteur du relais copie donc l'artefact
 * dans le workspace de sam. Contourner cette regle pour la demo aurait laisse
 * la demo reecrire la securite.
 *
 * ## Une seule session a la fois
 *
 * L'abonnement est unique et partage (plan, blocker 1) : les hotes sont
 * demarres et arretes L'UN APRES L'AUTRE, jamais les deux ensemble. La demo
 * serialise ce que le compte serialise de toute facon.
 *
 * ## Les plafonds, tous durs
 *
 * - Argent : 3 $ (`MAX_USD`), somme des `session.usage.costUsd` de TOUS les
 *   journaux, relue a chaque sondage. Depassement => arret immediat des
 *   hotes et sortie non nulle.
 * - Temps : 25 min (`TIMEOUT_MS`) hors throttling. « Hors throttling » est une
 *   vraie reserve : sous limitation de debit du soir, une session legitime
 *   peut attendre plus longtemps que son propre travail. Un depassement de
 *   temps ACCOMPAGNE d'un `session.rate_limited` est rapporte comme tel — le
 *   verdict distinct du lot 2 sert exactement a ca — et reste un echec, pour
 *   qu'aucune execution « verte parce qu'on a ete patient » ne compte.
 *
 * ## Verifications (toutes par code, jamais par juge LLM)
 *
 * 1. `workspace/analysis.md` existe et porte les 4 sections obligatoires
 *    (validation de schema par expression reguliere — le « check artefact
 *    structuré » du plan ; on mesure la forme, pas le fond, limite assumée).
 * 2. Une PR REELLE est ouverte sur le depot de test et contient le fichier
 *    `demo-<ts>.md` — identifiee par ce fichier, dont l'horodatage vient de
 *    cette execution, et non par un nom de branche que le modele reste libre
 *    de mieux choisir.
 * 3. `aziz cost` affiche un total sous le plafond.
 * 4. Les journaux des trois agents passent `verify()` (chaine de hachage +
 *    HMAC intacte).
 * 5. `session.rate_limited` est rapporte distinctement s'il survient.
 *
 * ## Usage
 *
 *   node examples/startup-team/demo.mjs
 *
 * Prerequis : `pnpm build`, un `claude` connecte en abonnement, un `gh`
 * authentifie (`gh auth login`) ayant le droit d'ouvrir une PR sur le depot de
 * test. Variables : `AZIZ_DEMO_REPO` (defaut ci-dessous), `AZIZ_DEMO_MAX_USD`,
 * `AZIZ_DEMO_TIMEOUT_MS`, `AZIZ_DEMO_KEEP=1` (conserver l'AZIZ_HOME ephemere
 * pour inspection).
 */

import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI_ENTRY = join(REPO_ROOT, 'packages', 'cli', 'dist', 'main.js');
const CORE_DIST = join(REPO_ROOT, 'packages', 'core', 'dist', 'index.js');
const HOST_DIST = join(REPO_ROOT, 'packages', 'agent-host', 'dist', 'index.js');
const TEAM_YAML = join(HERE, 'team.yaml');

/** Le depot de test du projet (state.json, `user_directives`). */
const TEST_REPO = process.env['AZIZ_DEMO_REPO'] ?? 'GhedamsiMohamedAziz/aziz-test-playground';
/** Plafond dur de la demo, en dollars (plan, Q3 : 3 $ pour la chaine a 3). */
const MAX_USD = Number(process.env['AZIZ_DEMO_MAX_USD'] ?? '3');
/** Plafond dur de duree, hors throttling (plan, « Ecarts de spec »). */
const TIMEOUT_MS = Number(process.env['AZIZ_DEMO_TIMEOUT_MS'] ?? String(25 * 60 * 1000));
/**
 * Cap par run passe a chaque hote. Volontairement large : ce n'est pas ce qui
 * borne la demo (le plafond global le fait), c'est ce qui empeche une session
 * throttlee d'etre tuee alors qu'elle travaille (lecon phase 3).
 */
const RUN_TIMEOUT_MS = 20 * 60 * 1000;
/** Intervalle de sondage des journaux et de l'artefact. */
const POLL_MS = 5_000;

/** Marque unique de cette execution : nomme la branche, le fichier, la PR. */
const STAMP = String(Date.now());
/** Le nom de branche DEMANDE a sam. Il reste libre d'en choisir un meilleur. */
const BRANCH = `aziz-demo-${STAMP}`;
/** L'identite de cette execution, celle sur laquelle on verifie. Voir {@link findDemoPull}. */
const DEMO_FILE = `demo-${STAMP}.md`;
/** La branche que sam a REELLEMENT poussee, lue sur la PR. Nettoyage. */
let prBranch = null;

/** Les 4 sections OBLIGATOIRES de l'artefact structure (plan, Q1). */
const REQUIRED_SECTIONS = ['Hypothèses', 'Options', 'Recommandation', 'Faits vs estimations'];
/** Le nom sous lequel l'analyse de robin arrive, portee par l'humain, chez sam. */
const ROBIN_HANDOFF = 'robin-analysis.md';

// ---------------------------------------------------------------------------
// Sortie
// ---------------------------------------------------------------------------

const startedAt = Date.now();

function elapsed() {
  const s = Math.round((Date.now() - startedAt) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function log(message) {
  console.log(`[${elapsed()}] ${message}`);
}

function step(title) {
  console.log('');
  log(`=== ${title}`);
}

/** Un echec attendu et explique (prerequis manquant, verification rouge). */
class DemoError extends Error {}

// ---------------------------------------------------------------------------
// Process fils reels
// ---------------------------------------------------------------------------

/** Environnement de TOUT ce que la demo lance : l'AZIZ_HOME ephemere. */
let demoEnv = process.env;

async function sh(binary, args, options = {}) {
  return execFileAsync(binary, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: demoEnv,
    ...options,
  });
}

/** Une invocation du VRAI binaire `aziz`, sur l'AZIZ_HOME ephemere. */
async function aziz(args) {
  const { stdout } = await sh(process.execPath, [CLI_ENTRY, ...args]);
  return stdout.trim();
}

/** Une invocation de `gh`. Le porteur du jeton est l'humain qui lance la demo. */
async function gh(args) {
  const { stdout } = await sh('gh', args);
  return stdout.trim();
}

async function ghApi(path, extra = []) {
  return JSON.parse(await gh(['api', path, ...extra]));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Prerequis
// ---------------------------------------------------------------------------

async function preflight() {
  step('Prerequis');

  for (const [what, path] of [
    ['le CLI `aziz`', CLI_ENTRY],
    ['@aziz/core', CORE_DIST],
    ['@aziz/agent-host', HOST_DIST],
  ]) {
    if (!existsSync(path)) {
      throw new DemoError(
        `${what} n'est pas construit (${path} absent). Lancez d'abord : pnpm build`,
      );
    }
  }

  try {
    const { stdout } = await sh('claude', ['--version']);
    log(`claude : ${stdout.trim()}`);
  } catch {
    throw new DemoError(
      'le binaire `claude` est introuvable ou ne repond pas. La demo depense de vraies ' +
        "sessions sur l'abonnement : aucun substitut n'est fabrique.",
    );
  }

  let token;
  try {
    token = await gh(['auth', 'token']);
  } catch {
    throw new DemoError("`gh` n'est pas authentifie. Lancez : gh auth login");
  }
  if (token === '') {
    throw new DemoError('`gh auth token` a repondu vide.');
  }

  // Le depot doit exister ET etre ecrivable : une demo qui decouvre au bout de
  // 20 minutes qu'elle ne peut pas ouvrir de PR a brule le budget pour rien.
  const repo = await ghApi(`repos/${TEST_REPO}`);
  if (repo.permissions?.push !== true) {
    throw new DemoError(
      `le jeton \`gh\` n'a pas le droit d'ecrire sur ${TEST_REPO} (permissions.push != true).`,
    );
  }
  log(`depot de test : ${TEST_REPO} (push autorise)`);
  log(`plafond : ${MAX_USD.toFixed(2)} $ / ${Math.round(TIMEOUT_MS / 60000)} min`);
  return token;
}

// ---------------------------------------------------------------------------
// Journaux : cout, verdicts, integrite
// ---------------------------------------------------------------------------

/** Le journal NDJSON d'un agent, ligne par ligne. Absent => vide. */
async function readJournal(home, agent) {
  const path = join(home, 'agents', agent, 'state', 'audit.ndjson');
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const events = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Une ligne partielle : le journal est en cours d'ecriture par l'hote.
      // On l'ignore pour ce sondage; `verify()` tranchera a la fin.
    }
  }
  return events;
}

/**
 * Le cout total observe, somme des `session.usage.costUsd` de tous les agents.
 *
 * C'est la source la plus fraiche (l'hote l'ecrit au moment ou le tour se
 * termine) ; le grand livre de la company, lu par `aziz cost`, est verifie
 * separement a la fin.
 */
async function totalCostUsd(home, agents) {
  let total = 0;
  for (const agent of agents) {
    for (const event of await readJournal(home, agent)) {
      if (event.type === 'session.usage' && typeof event.data?.costUsd === 'number') {
        total += event.data.costUsd;
      }
    }
  }
  return total;
}

/**
 * L'agent a-t-il fini ce qu'il avait commence ?
 *
 * Vrai quand chaque `session.start` a trouve sa fin — `session.done`, ou l'un
 * des deux verdicts d'echec du lot 2 (`session.rate_limited`, distinct de
 * `session.failed`). Il faut au moins une session : un agent qui n'a rien
 * commence n'a rien fini.
 *
 * Ce n'est pas du zele. Le livrable apparait sur le disque AVANT la fin du
 * tour, et c'est a la FIN du tour que l'hote ecrit `session.usage` puis
 * enregistre la depense au grand livre. Couper l'hote des que le fichier
 * existe donnait donc une demo verte au dollar zero — non pas parce qu'elle
 * etait gratuite, mais parce que la facture n'avait pas encore ete ecrite.
 * Un plafond qu'on tient en n'ayant jamais mesure ne tient rien.
 */
async function sessionsSettled(home, agent) {
  let started = 0;
  let ended = 0;
  for (const event of await readJournal(home, agent)) {
    if (event.type === 'session.start') started += 1;
    if (
      event.type === 'session.done' ||
      event.type === 'session.failed' ||
      event.type === 'session.rate_limited'
    ) {
      ended += 1;
    }
  }
  return started > 0 && started === ended;
}

/** Les evenements `session.rate_limited` de tous les agents (lot 2, verdict distinct). */
async function rateLimits(home, agents) {
  const seen = [];
  for (const agent of agents) {
    for (const event of await readJournal(home, agent)) {
      if (event.type === 'session.rate_limited') {
        seen.push({ agent, ts: event.ts, error: event.data?.error ?? null });
      }
    }
  }
  return seen;
}

/**
 * `verify()` sur le VRAI journal de l'agent, avec la VRAIE cle HMAC tiree de
 * son coffre age. Le coffre s'ouvre avec l'identite posee sur le disque de
 * l'AZIZ_HOME ephemere — la demo est lancee par l'operateur, qui est
 * legitimement porteur de cette identite.
 *
 * @returns `null` si la chaine est intacte, sinon le `seq` de la premiere
 *   entree cassee.
 */
async function verifyJournal(home, agent) {
  const { AgeFileVault, FileEventJournal } = await import(CORE_DIST);
  const { agentDirLayout, ensureJournalHmacKey } = await import(HOST_DIST);
  const layout = agentDirLayout(join(home, 'agents', agent));
  const vault = AgeFileVault.create({
    filePath: layout.secretsAge,
    identity: (await readFile(layout.ageKey, 'utf8')).trim(),
  });
  const journal = FileEventJournal.create({
    filePath: layout.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });
  return journal.verify();
}

// ---------------------------------------------------------------------------
// Sante des hotes
// ---------------------------------------------------------------------------

/**
 * L'hote detache de `agent` tourne-t-il encore ? (signal 0 sur son pid).
 *
 * Le pid vient de ce que `aziz deploy` a IMPRIME, pas de `state/host.pid` :
 * l'hote n'ecrit son pidfile qu'a la fin de son demarrage, si bien qu'un
 * sondage lance dans la seconde qui suit le deploiement voit legitimement un
 * pidfile absent. Le prendre pour un hote mort, c'est diagnostiquer un
 * cadavre pendant que le patient enfile sa veste (constate : la demo est
 * partie en echec a 00:10 sur un robin parfaitement vivant).
 */
function hostAlive(agent) {
  const pid = hostPids.get(agent);
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Les dernieres lignes du log de l'hote, pour joindre au diagnostic. */
async function tailHostLog(home, agent, lines = 30) {
  try {
    const raw = await readFile(join(home, 'agents', agent, 'state', 'host.log'), 'utf8');
    return raw.split('\n').slice(-lines).join('\n');
  } catch {
    return '(aucun log)';
  }
}

// ---------------------------------------------------------------------------
// Retrouver la PR de cette execution
// ---------------------------------------------------------------------------

/**
 * La PR ouverte par sam pour CETTE execution, ou `null` tant qu'elle n'existe
 * pas.
 *
 * Elle est identifiee par le **fichier** `demo-<ts>.md`, pas par le nom de
 * branche. La difference n'est pas cosmetique : `BRANCH` est un nom qu'on
 * *demande* au modele, et un modele qui exerce son jugement le renomme —
 * constate, il a livre `sam/export-analysis-summary`, un meilleur nom que
 * celui demande. La demo attendait alors indefiniment une branche qui
 * n'arriverait jamais, et aurait declare l'echec d'un travail parfaitement
 * fait.
 *
 * Le `<ts>` du fichier, lui, vient de cette execution-ci et de nulle part
 * ailleurs : c'est une identite qu'on possede, pas une convention qu'on
 * espere. On ne regarde que les PR ouvertes depuis le debut de la demo, pour
 * ne pas fouiller l'historique du depot a chaque sondage.
 */
async function findDemoPull() {
  const pulls = await ghApi(
    `repos/${TEST_REPO}/pulls?state=open&sort=created&direction=desc&per_page=30`,
  );
  for (const pull of pulls) {
    if (Date.parse(pull.created_at) < startedAt - 60_000) continue;
    const files = await ghApi(`repos/${TEST_REPO}/pulls/${String(pull.number)}/files?per_page=100`);
    if (files.some((file) => file.filename === DEMO_FILE)) {
      return pull;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Attente bornee : argent, temps, et le verdict rate_limited rendu visible
// ---------------------------------------------------------------------------

/**
 * Sonde `predicate` jusqu'a ce qu'il rende vrai, ou jusqu'a l'un des deux
 * plafonds durs. Le plafond d'argent est verifie a CHAQUE tour, pas seulement
 * a la fin : c'est la seule facon qu'un arret dur en soit reellement un.
 */
async function waitFor(what, predicate, context) {
  const { home, agents, deadline } = context;
  log(`attente : ${what}`);
  for (;;) {
    const value = await predicate();
    if (value) {
      log(`ok : ${what}`);
      return value;
    }

    // Un hote mort n'arrivera jamais : attendre 25 minutes qu'un process
    // eteint produise un artefact est le pire des diagnostics. La fin de la
    // journee d'un hote se lit dans son propre log, joint ici.
    for (const agent of running) {
      if (!hostAlive(agent)) {
        throw new DemoError(
          `l'hote de ${agent} s'est arrete pendant « ${what} ». Fin de son log :\n` +
            `${await tailHostLog(home, agent)}`,
        );
      }
    }

    const spent = await totalCostUsd(home, agents);
    if (spent >= MAX_USD) {
      throw new DemoError(
        `PLAFOND ATTEINT : ${spent.toFixed(4)} $ >= ${MAX_USD.toFixed(2)} $ en attendant « ${what} ». ` +
          'Arret dur, comme prevu.',
      );
    }

    if (Date.now() >= deadline) {
      const throttled = await rateLimits(home, agents);
      const suffix =
        throttled.length > 0
          ? ` — ${String(throttled.length)} session(s) en rate limit pendant ce temps ` +
            `(${throttled.map((r) => r.agent).join(', ')}) : le plafond de 25 min est « hors ` +
            'throttling », et ce depassement-ci est throttle. Il reste un echec.'
          : ' — aucun rate limit journalise : le temps a ete passe a travailler, pas a attendre.';
      throw new DemoError(`DELAI DEPASSE en attendant « ${what} »${suffix}`);
    }

    await sleep(POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// Cycle de vie des hotes (une seule session a la fois)
// ---------------------------------------------------------------------------

const running = new Set();
/** Le pid que `aziz deploy` a imprime, par agent. Voir {@link hostAlive}. */
const hostPids = new Map();

/**
 * Demarre le VRAI hote detache de l'agent, par le VRAI chemin
 * (`aziz deploy --local`), en mode idle.
 *
 * `AZIZ_IDLE=1` n'est pas un raccourci : `deploy` ouvre stdin sur /dev/null, et
 * le mode chat prendrait cet EOF immediat pour la fin de la conversation et
 * sortirait dans la milliseconde (lecon phase 2). Le mode idle est celui qui a
 * une horloge : il bat toutes les 30 s, et c'est ce battement qui fait tourner
 * la boucle d'autonomie et le drain d'inbox.
 */
async function deploy(agent) {
  const out = await aziz(['deploy', agent, '--local']);
  log(out);
  const pid = Number(/\(pid (\d+)\)/.exec(out)?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new DemoError(
      `pid illisible dans la sortie de \`aziz deploy ${agent} --local\` : ${out}`,
    );
  }
  hostPids.set(agent, pid);
  running.add(agent);
}

async function stop(agent) {
  if (!running.has(agent)) return;
  try {
    log(await aziz(['stop', agent]));
  } catch (error) {
    log(`avertissement : arret de ${agent} : ${error.message}`);
  }
  running.delete(agent);
}

async function stopAll() {
  for (const agent of [...running]) {
    await stop(agent);
  }
}

// ---------------------------------------------------------------------------
// Les deux taches
// ---------------------------------------------------------------------------

/**
 * (a) robin, problem-solver. Il ANALYSE : pas de GitHub, pas de code, un
 * artefact structure sur le disque. Les 4 sections sont nommees mot pour mot
 * parce que c'est exactement ce que la verification lira.
 */
function analysisTaskDescription() {
  return [
    'Analyse de faisabilite : ajouter une commande `aziz export` au CLI du projet.',
    '',
    'Produis UN SEUL livrable : le fichier `analysis.md`, a la racine de ton workspace',
    '(chemin exact : `analysis.md`, relatif a ton repertoire de travail courant).',
    '',
    'Il DOIT contenir ces quatre sections, avec ces titres exacts, dans cet ordre :',
    '',
    '## Hypothèses',
    '## Options',
    '## Recommandation',
    '## Faits vs estimations',
    '',
    'Regles :',
    "- Tu n'as pas acces a GitHub et tu n'en as pas besoin : tu analyses, tu ne codes pas.",
    "- N'ecris aucun autre fichier, ne modifie aucun code.",
    '- Distingue explicitement fait, estimation et opinion dans la derniere section.',
    '- Sois bref : une page suffit. Quand `analysis.md` est ecrit, marque la tache',
    '  terminee avec mcp__azizco__task_update puis arrete-toi.',
  ].join('\n');
}

/**
 * (b) sam, engineer. Il EXECUTE : un fichier, une branche, une PR reelle. Le
 * resume vient de l'analyse de robin, deposee dans son workspace par le
 * porteur du relais — sam ne peut pas aller la chercher chez robin.
 */
function prTaskDescription() {
  return [
    `Le fichier \`${ROBIN_HANDOFF}\` a ete depose dans ton workspace : c'est l'analyse de`,
    'faisabilite ecrite par Robin. Ton workspace est deja un clone du depot',
    `${TEST_REPO}, avec son remote configure.`,
    '',
    'Fais exactement ceci, une commande Bash par appel (jamais de &&, de ; ni de pipe) :',
    '',
    `1. Lis \`${ROBIN_HANDOFF}\`.`,
    `2. Ecris le fichier \`${DEMO_FILE}\` contenant UNE SEULE ligne : le resume en une`,
    "   phrase de la recommandation de Robin. Rien d'autre.",
    `3. git checkout -b ${BRANCH}`,
    `4. git add ${DEMO_FILE}`,
    `5. git commit -m "${DEMO_FILE} : resume de l'analyse de Robin"`,
    `6. git push -u origin ${BRANCH}`,
    `7. gh pr create --head ${BRANCH} --base main --title "Demo gate 3 agents (${STAMP})" --body "Resume de l'analyse de faisabilite de Robin. PR de demonstration, fermee automatiquement."`,
    '8. Marque la tache terminee avec mcp__azizco__task_update, puis arrete-toi.',
    '',
    'Regles :',
    `- Ne committe QUE \`${DEMO_FILE}\` : \`${ROBIN_HANDOFF}\` reste hors du depot.`,
    "- Aucun test n'est attendu pour un fichier texte : n'en ecris aucun.",
    '- Ne pousse jamais sur main.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Verifications
// ---------------------------------------------------------------------------

/**
 * La validation de schema de l'artefact non technique — le « check artefact
 * structuré » du plan (Q1), et la raison pour laquelle il n'y a pas de juge
 * LLM ici : une expression reguliere ne peut pas etre persuadee.
 *
 * On mesure la FORME (les 4 sections sont la, dans l'ordre, et chacune a du
 * contenu). Le fond n'est pas mesure : limite assumee et documentee.
 */
function validateAnalysisSchema(text) {
  const problems = [];
  const positions = [];

  for (const section of REQUIRED_SECTIONS) {
    // Ancre de titre markdown : `## <section>` en debut de ligne. L'accent est
    // dans le titre demande, donc dans l'attendu : pas de tolerance muette.
    const heading = new RegExp(
      `^##\\s+${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
      'mu',
    );
    const match = heading.exec(text);
    if (match === null) {
      problems.push(`section « ## ${section} » absente`);
      continue;
    }
    positions.push({ section, index: match.index, end: match.index + match[0].length });
  }

  if (problems.length === 0) {
    const ordered = [...positions].sort((a, b) => a.index - b.index);
    if (ordered.map((p) => p.section).join('|') !== REQUIRED_SECTIONS.join('|')) {
      problems.push(`sections dans le desordre : ${ordered.map((p) => p.section).join(' -> ')}`);
    }
    for (let i = 0; i < ordered.length; i += 1) {
      const next = ordered[i + 1];
      const body = text.slice(ordered[i].end, next === undefined ? text.length : next.index).trim();
      if (body === '') {
        problems.push(`section « ## ${ordered[i].section} » vide`);
      }
    }
  }

  return problems;
}

// ---------------------------------------------------------------------------
// Nettoyage
// ---------------------------------------------------------------------------

/**
 * Referme la PR et supprime la branche. Le depot de test doit finir la demo
 * dans l'etat ou il l'a commencee — une demo qui laisse des PR ouvertes rend
 * la suivante illisible.
 */
async function cleanupGitHub() {
  // Retrouvee par le fichier, comme la verification : une demo qui a echoue
  // AVANT d'avoir lu la PR n'en connait pas la branche, et c'est justement ce
  // cas-la qui laisse des dechets.
  let pull = null;
  try {
    pull = await findDemoPull();
  } catch (error) {
    log(`avertissement : recherche de la PR a nettoyer : ${error.message}`);
  }
  if (pull !== null) {
    try {
      await gh(['pr', 'close', String(pull.number), '--repo', TEST_REPO, '--delete-branch']);
      log(
        `nettoyage : PR #${String(pull.number)} fermee, branche ${String(pull.head.ref)} supprimee`,
      );
      return;
    } catch (error) {
      log(`avertissement : fermeture de la PR : ${error.message}`);
    }
  }
  // Pas de PR (ou fermeture ratee) : la branche peut exister quand meme. On ne
  // connait alors que celle qui a ete DEMANDEE, plus celle lue sur la PR si on
  // est alle jusque-la.
  for (const branch of new Set([prBranch, BRANCH].filter((name) => name !== null))) {
    try {
      await gh(['api', '-X', 'DELETE', `repos/${TEST_REPO}/git/refs/heads/${branch}`]);
      log(`nettoyage : branche ${branch} supprimee`);
    } catch {
      // Elle n'a jamais ete poussee : rien a nettoyer.
    }
  }
}

// ---------------------------------------------------------------------------
// La demo
// ---------------------------------------------------------------------------

async function main() {
  const ghPat = await preflight();

  const home = await mkdtemp(join(tmpdir(), 'aziz-demo-'));
  demoEnv = {
    ...process.env,
    AZIZ_HOME: home,
    // Le mode des hotes lances par `deploy --local` : ni Slack, ni stdin.
    AZIZ_IDLE: '1',
    // Le cap du backend, expose plutot qu'elargi en aveugle (lecon phase 3).
    AZIZ_RUN_TIMEOUT_MS: String(RUN_TIMEOUT_MS),
  };
  const agents = ['sam', 'robin', 'casey'];
  const deadline = Date.now() + TIMEOUT_MS;
  const context = { home, agents, deadline };
  log(`AZIZ_HOME ephemere : ${home}`);

  const report = { costUsd: 0, prNumber: null, prUrl: null, rateLimited: [] };

  try {
    // -----------------------------------------------------------------------
    step("1. L'equipe (aziz team create, mode local, sans Slack)");
    // -----------------------------------------------------------------------
    log(await aziz(['team', 'create', '--file', TEAM_YAML, '--dry-run']));
    // `--yes` : ce script est deja la confirmation humaine (findings review
    // §11) -- sans elle `team create` attendrait une reponse sur un stdin
    // que ce process fils n'a pas.
    log(await aziz(['team', 'create', '--file', TEAM_YAML, '--yes']));
    // Pas de `team link` : lier les pairs demande une vraie app Slack par
    // agent (creation manuelle). Les hotes tournent en idle, ce qui est
    // exactement le mode « chat/idle » que le gate demande.

    // -----------------------------------------------------------------------
    step('2. Le jeton GitHub, injecte a sam seulement');
    // -----------------------------------------------------------------------
    // L'humain qui lance la demo EST le porteur du jeton : `gh auth token`
    // rend le sien, la demo le passe par fichier 0600 et l'efface aussitot —
    // jamais sur argv, ou `ps` le lirait.
    const patFile = join(home, 'gh.pat');
    await writeFile(patFile, `${ghPat}\n`, { mode: 0o600 });
    await chmod(patFile, 0o600);
    try {
      log(await aziz(['connect', 'github', 'sam', '--pat-file', patFile]));
    } finally {
      await rm(patFile, { force: true });
    }
    // robin n'en recoit AUCUN, deliberement : le plan lui demande d'analyser,
    // et un agent qui n'a pas de credential ne peut pas deriver vers l'action.

    // Le workspace de sam est un vrai clone, avec le credential dans le
    // remote — meme recette que l'e2e de la phase 3, la seule qui pousse pour
    // de vrai avec le jeton que l'hote injecte aussi dans la session.
    // Findings review §5: a token embedded in the remote URL (`https://x-access-
    // token:<pat>@github.com/...`) is written verbatim into `samWorkspace/.git/
    // config` by `git clone` and stays there for the life of the workspace —
    // readable by anyone who can read that file, long after this script exits.
    // `http.extraHeader` carries the same Basic-auth credential PER COMMAND,
    // via `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` environment variables rather
    // than `-c` on argv (so it never lands in `ps` either), and git never
    // persists an env-sourced config value anywhere on disk.
    const samWorkspace = join(home, 'agents', 'sam', 'workspace');
    const cloneAuthHeader = `AUTHORIZATION: basic ${Buffer.from(
      `x-access-token:${ghPat}`,
      'utf8',
    ).toString('base64')}`;
    await sh(
      'git',
      ['clone', '--depth', '1', `https://github.com/${TEST_REPO}.git`, samWorkspace],
      {
        env: {
          ...demoEnv,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.extraHeader',
          GIT_CONFIG_VALUE_0: cloneAuthHeader,
        },
      },
    );
    await sh('git', ['-C', samWorkspace, 'config', 'user.email', 'sam@example.com']);
    await sh('git', ['-C', samWorkspace, 'config', 'user.name', 'Sam (aziz demo)']);
    log(`workspace de sam : clone de ${TEST_REPO}`);

    // -----------------------------------------------------------------------
    step('3. Doctor : chaque agent peut-il executer ?');
    // -----------------------------------------------------------------------
    for (const agent of ['sam', 'robin', 'casey']) {
      try {
        await aziz(['doctor', agent]);
        log(`doctor ${agent} : ok`);
      } catch (error) {
        // `doctor` sort non nul quand un agent execution NE PEUT PAS executer.
        // Ce n'est pas fatal ici (robin n'a volontairement pas de GitHub), mais
        // ca doit etre visible : un agent muet est le pire des diagnostics.
        log(`doctor ${agent} : verdict non nul —\n${error.stdout ?? error.message}`);
      }
    }

    // -----------------------------------------------------------------------
    step('4. La demande : goal, projet, et la tache (a) pour robin');
    // -----------------------------------------------------------------------
    for (const [name, role] of [
      ['sam', 'engineer'],
      ['robin', 'problem-solver'],
      ['casey', 'pm'],
    ]) {
      log(await aziz(['member', 'add', name, '--role', role, '--kind', 'agent']));
    }

    const goalOut = await aziz([
      'goal',
      'add',
      'Donner aux equipes un moyen de sortir leurs donnees',
      '--why',
      "Sans export, un utilisateur est captif : c'est un risque produit avant d'etre une fonctionnalite.",
    ]);
    log(goalOut);
    const goalId = /Objectif cree : (\S+)/.exec(goalOut)?.[1];
    if (goalId === undefined) throw new DemoError(`id d'objectif illisible dans : ${goalOut}`);

    const projectOut = await aziz(['project', 'add', 'Commande aziz export', '--goal', goalId]);
    log(projectOut);
    const projectId = /Projet cree : (\S+)/.exec(projectOut)?.[1];
    if (projectId === undefined) throw new DemoError(`id de projet illisible dans : ${projectOut}`);

    const analysisOut = await aziz([
      'task',
      'add',
      'Analyse de faisabilite de `aziz export`',
      '--project',
      projectId,
      '--description',
      analysisTaskDescription(),
      '--assign',
      'robin',
    ]);
    log(analysisOut);
    const analysisTaskId = /Tache creee : (\S+)/.exec(analysisOut)?.[1];
    if (analysisTaskId === undefined) {
      throw new DemoError(`id de tache illisible dans : ${analysisOut}`);
    }
    // `ready` est ce que la boucle d'autonomie ramasse ; `backlog` ne l'est par
    // personne. C'est l'humain qui ouvre la vanne.
    log(await aziz(['task', 'status', analysisTaskId, 'ready']));

    // -----------------------------------------------------------------------
    step('5. Robin travaille (hote reel, tick reel)');
    // -----------------------------------------------------------------------
    const analysisPath = join(home, 'agents', 'robin', 'workspace', 'analysis.md');
    await deploy('robin');
    let analysisText = '';
    try {
      await waitFor(
        'robin produit workspace/analysis.md et termine son tour',
        async () => {
          let text;
          try {
            text = await readFile(analysisPath, 'utf8');
          } catch (error) {
            if (error.code === 'ENOENT') return false;
            throw error;
          }
          // Un fichier peut apparaitre vide avant d'etre ecrit : on ne
          // declare la victoire que sur un contenu qui passe le schema...
          if (validateAnalysisSchema(text).length > 0) return false;
          // ... et que sur un tour ALLE A SON TERME, sans quoi la depense
          // n'est pas encore ecrite et le plafond ne mesure rien.
          if (!(await sessionsSettled(home, 'robin'))) return false;
          analysisText = text;
          return true;
        },
        context,
      );
    } finally {
      // Une seule session a la fois : robin s'arrete AVANT que sam demarre.
      await stop('robin');
    }
    log(await aziz(['task', 'show', analysisTaskId]));

    // -----------------------------------------------------------------------
    step("6. Verification 1 : le schema de l'artefact structure");
    // -----------------------------------------------------------------------
    const schemaProblems = validateAnalysisSchema(analysisText);
    if (schemaProblems.length > 0) {
      throw new DemoError(`analysis.md ne respecte pas le schema : ${schemaProblems.join(' ; ')}`);
    }
    log(`analysis.md : 4/4 sections, dans l'ordre, non vides (${analysisText.length} octets)`);

    // -----------------------------------------------------------------------
    step('7. Le point de controle HUMAIN : le relais vers sam');
    // -----------------------------------------------------------------------
    // La tache (b) n'existait pas avant cette ligne. C'est le plan : un agent
    // n'assigne pas de travail a un autre, l'humain le fait — apres avoir vu
    // le livrable precedent.
    await writeFile(join(samWorkspace, ROBIN_HANDOFF), analysisText, { mode: 0o600 });
    log(`analyse de robin copiee dans le workspace de sam (${ROBIN_HANDOFF})`);

    const prOut = await aziz([
      'task',
      'add',
      `Resumer l'analyse et ouvrir la PR (${STAMP})`,
      '--project',
      projectId,
      '--description',
      prTaskDescription(),
      '--assign',
      'sam',
    ]);
    log(prOut);
    const prTaskId = /Tache creee : (\S+)/.exec(prOut)?.[1];
    if (prTaskId === undefined) throw new DemoError(`id de tache illisible dans : ${prOut}`);
    log(await aziz(['task', 'status', prTaskId, 'ready']));

    // -----------------------------------------------------------------------
    step('8. Sam travaille (hote reel, PR reelle)');
    // -----------------------------------------------------------------------
    await deploy('sam');
    let pull;
    try {
      pull = await waitFor(
        `sam ouvre une PR portant ${DEMO_FILE} et termine son tour`,
        async () => {
          const found = await findDemoPull();
          if (found === null) return null;
          // Meme raison que pour robin : la PR existe avant la fin du tour, et
          // la facture s'ecrit a la fin du tour.
          return (await sessionsSettled(home, 'sam')) ? found : null;
        },
        context,
      );
    } finally {
      await stop('sam');
    }
    report.prNumber = pull.number;
    report.prUrl = pull.html_url;
    // La branche est celle que sam a REELLEMENT poussee, relue sur la PR : le
    // nettoyage doit suivre le travail, pas la consigne.
    prBranch = pull.head.ref;
    log(`PR #${String(pull.number)} sur ${prBranch} : ${pull.html_url}`);
    if (prBranch !== BRANCH) {
      log(
        `note : sam a nomme sa branche ${prBranch} plutot que ${BRANCH} — la PR est identifiee par ${DEMO_FILE}, pas par le nom de branche.`,
      );
    }
    log(await aziz(['task', 'show', prTaskId]));

    // -----------------------------------------------------------------------
    step('9. Verification 2 : la PR porte bien le livrable');
    // -----------------------------------------------------------------------
    const file = await ghApi(`repos/${TEST_REPO}/contents/${DEMO_FILE}?ref=${prBranch}`);
    if (file.encoding !== 'base64') {
      throw new DemoError(
        `${DEMO_FILE} rendu dans un encodage inattendu : ${String(file.encoding)}`,
      );
    }
    const summary = Buffer.from(file.content, 'base64').toString('utf8').trim();
    if (summary === '') {
      throw new DemoError(`${DEMO_FILE} est vide : le resume de l'analyse manque.`);
    }
    log(`${DEMO_FILE} sur la branche : « ${summary.split('\n')[0]} »`);

    // La session de sam a bien eu lieu : sans elle, une PR sur cette branche
    // ne pourrait venir que d'ailleurs, et la chaine ne serait pas prouvee.
    const samSessions = (await readJournal(home, 'sam')).filter((e) => e.type === 'session.usage');
    if (samSessions.length === 0) {
      throw new DemoError(
        'aucune session facturee dans le journal de sam : la PR ne vient pas de lui.',
      );
    }
    log(`journal de sam : ${String(samSessions.length)} tour(s) factures`);

    // -----------------------------------------------------------------------
    step('10. Verification 3 : le cout, par `aziz cost`');
    // -----------------------------------------------------------------------
    const costReport = await aziz(['cost', '--verify']);
    console.log(costReport);
    const totalLine = /TOTAL\s*:\s*\$?\s*([0-9]+(?:\.[0-9]+)?)/.exec(costReport);
    if (totalLine === null) {
      throw new DemoError(`\`aziz cost\` n'a pas affiche de TOTAL :\n${costReport}`);
    }
    const ledgerTotal = Number(totalLine[1]);
    report.costUsd = ledgerTotal;
    if (!(ledgerTotal < MAX_USD)) {
      throw new DemoError(
        `cout total ${ledgerTotal.toFixed(4)} $ : le plafond de ${MAX_USD.toFixed(2)} $ n'est pas tenu.`,
      );
    }
    if (costReport.includes('ECART')) {
      throw new DemoError(
        `\`aziz cost --verify\` signale un ecart ledger/journal :\n${costReport}`,
      );
    }
    // `aziz cost` arrondit a deux decimales, si bien qu'un total « 0.00 »
    // pourrait etre lu comme « sous le plafond ». Le journal, lui, garde la
    // precision complete : c'est lui qui dit si de l'argent a REELLEMENT ete
    // depense. Sans ce controle, le plafond serait tenu par une demo qui n'a
    // rien fait — exactement le faux vert attrape a l'execution precedente.
    const journalTotal = await totalCostUsd(home, agents);
    if (!(journalTotal > 0)) {
      throw new DemoError(
        'aucune depense dans les journaux : aucun tour n est alle a son terme, ' +
          'le plafond n a donc rien mesure.',
      );
    }
    log(
      `cout : ${ledgerTotal.toFixed(4)} $ au grand livre, ${journalTotal.toFixed(4)} $ aux journaux, ` +
        `plafond ${MAX_USD.toFixed(2)} $`,
    );

    // -----------------------------------------------------------------------
    step('11. Verification 4 : rate limits, et integrite des journaux');
    // -----------------------------------------------------------------------
    report.rateLimited = await rateLimits(home, agents);
    if (report.rateLimited.length > 0) {
      // Le correctif du lot 2 a l'oeuvre : un quota epuise n'est PAS un agent
      // qui plante. Il est visible, nomme, et n'invalide pas la demo.
      log(`session.rate_limited : ${String(report.rateLimited.length)} occurrence(s) —`);
      for (const hit of report.rateLimited) {
        log(`  ${hit.agent} @ ${String(hit.ts)} : ${String(hit.error ?? '(sans message)')}`);
      }
    } else {
      log("session.rate_limited : aucune (rien n'a ete throttle pendant cette execution)");
    }

    const failedSessions = [];
    for (const agent of agents) {
      for (const event of await readJournal(home, agent)) {
        if (event.type === 'session.failed') {
          failedSessions.push(`${agent}: ${String(event.data?.error ?? 'sans message')}`);
        }
      }
    }
    if (failedSessions.length > 0) {
      // Distinct d'un rate limit, exactement comme le lot 2 le demande.
      log(`session.failed (echecs reels, pas du throttling) : ${failedSessions.join(' | ')}`);
    }

    for (const agent of agents) {
      const broken = await verifyJournal(home, agent);
      if (broken !== null) {
        throw new DemoError(`journal de ${agent} casse a l'entree seq=${String(broken)}`);
      }
      log(`journal de ${agent} : verify() intact`);
    }

    // -----------------------------------------------------------------------
    step('DEMO VERTE — gate 3 agents');
    // -----------------------------------------------------------------------
    log(`duree   : ${elapsed()} (plafond ${String(Math.round(TIMEOUT_MS / 60000))} min)`);
    log(`cout    : ${report.costUsd.toFixed(4)} $ (plafond ${MAX_USD.toFixed(2)} $)`);
    log(`PR      : ${String(report.prUrl)}`);
    log(`throttle: ${String(report.rateLimited.length)} session(s) rate_limited`);
  } finally {
    await stopAll();
    await cleanupGitHub();
    if (process.env['AZIZ_DEMO_KEEP'] === '1') {
      log(`AZIZ_HOME conserve pour inspection : ${home}`);
    } else {
      await rm(home, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error('');
  console.error(
    error instanceof DemoError
      ? `[${elapsed()}] DEMO ROUGE : ${error.message}`
      : `[${elapsed()}] DEMO ROUGE (inattendu) : ${error.stack ?? String(error)}`,
  );
  process.exitCode = 1;
});
