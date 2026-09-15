/**
 * Les lectures SQLite du dashboard, hors de sa boucle d'événements.
 *
 * ## Cause racine
 *
 * `node:sqlite` est **synchrone**. Un `db.prepare(...).all()` ne rend pas la
 * main tant que SQLite n'a pas répondu, et dans un serveur à un seul fil cela
 * veut dire que la boucle d'événements entière s'arrête — y compris pour les
 * requêtes qui ne touchent aucune base. `company.sqlite` est ouverte par
 * jusqu'à trois hôtes, le CLI et ce dashboard : un écrivain qui tient un verrou
 * exclusif gèle donc tout le dashboard, pas seulement la route qui lit.
 *
 * La correction précédente réglait le `busy_timeout` du lecteur à 250 ms et
 * traduisait le `SQLITE_BUSY` en 503 `Retry-After`. C'était honnête, et
 * c'était le traitement du symptôme : le gel devenait court et visible au lieu
 * de disparaître. Il fallait même qu'il reste court, précisément parce qu'il
 * arrêtait tout — de sorte qu'une lecture qui AURAIT abouti en 300 ms était
 * abandonnée par principe.
 *
 * ## Conception
 *
 * Les lectures partent dans un `worker_threads` Worker ({@link WorkerReadStore},
 * `read-worker.ts`). La boucle principale n'ouvre plus jamais de `DatabaseSync`
 * en lecture ; elle poste un message et attend une promesse, ce qui est
 * asynchrone par construction. Deux conséquences, qui sont le fond du sujet :
 *
 * - le `busy_timeout` du lecteur redevient celui de tout le monde (5 s,
 *   {@link DEFAULT_SQLITE_BUSY_TIMEOUT_MS}) : une lecture qui peut aboutir
 *   aboutit, puisque l'attente ne coûte plus qu'un fil dédié ;
 * - ce qui est borné n'est plus la durée de la LECTURE mais celle de
 *   l'ATTENTE D'UN CLIENT ({@link DASHBOARD_READ_TIMEOUT_MS}). Ce sont deux
 *   affirmations différentes, et les confondre était l'erreur.
 *
 * Les opérations sont **nommées** plutôt que « exécute ce SQL » : le worker
 * n'accepte que les lectures dont les routes ont besoin, chacune sur UNE
 * connexion, ce qui préserve aussi la cohérence d'un tableau de bord dont les
 * objectifs, les projets, les tâches et les dépendances doivent venir du même
 * instantané.
 */

import { Worker } from 'node:worker_threads';

/** Une ligne de `spend`. */
export interface SpendRow {
  agent: string;
  ts: string;
  usd: number;
}

/** Une ligne de `budgets` (les plafonds APPLIQUÉS, distincts d'`agent.yaml`). */
export interface BudgetRow {
  agent: string;
  per_task_usd: number;
  per_day_usd: number;
  per_month_usd: number;
}

/** Une ligne de `goals`. */
export interface GoalRow {
  id: string;
  title: string;
  why: string;
  status: string;
}

/** Une ligne de `projects`. */
export interface ProjectRow {
  id: string;
  goal_id: string;
  title: string;
  status: string;
}

/**
 * Une ligne de `tasks` du tableau.
 *
 * `due_at` est DÉCLARÉ ici, pas garanti : une `company.sqlite` écrite par un
 * AZIZ plus ancien n'a pas la colonne, et le worker n'en sélectionne alors
 * aucune — la propriété est absente à l'exécution, comme elle l'était déjà
 * quand les routes castaient elles-mêmes le résultat de `.all()`. C'est
 * pourquoi chaque lecteur écrit `row.due_at ?? null`.
 */
export interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  assignee: string | null;
  priority: number;
  updated_at: string;
  due_at: string | null;
}

/** Une tâche de la frise, qui a besoin en plus de sa date de création. */
export interface TimelineTaskRow extends TaskRow {
  created_at: string;
}

/** La tâche « en cours » d'un agent : la carte n'en affiche pas plus. */
export interface CurrentTaskRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  updated_at: string;
}

/** Une arête de `task_deps`. */
export interface DepRow {
  task_id: string;
  blocked_by: string;
}

/**
 * Ce que toute lecture rapporte : `available: false` quand `company.sqlite`
 * n'existe pas encore, ce qui n'est pas une panne mais une flotte neuve.
 */
export interface CompanyOverviewRead {
  available: boolean;
  goals: GoalRow[];
  projects: ProjectRow[];
  tasks: TaskRow[];
  deps: DepRow[];
}

export interface BudgetsRead {
  available: boolean;
  spend: SpendRow[];
  budgets: BudgetRow[];
}

export interface SpendRead {
  available: boolean;
  spend: SpendRow[];
}

export interface AgentNowRead {
  available: boolean;
  task: CurrentTaskRow | null;
  dayUsd: number;
  monthUsd: number;
}

export interface SetupStatusRead {
  available: boolean;
  firstTaskAssigned: boolean;
}

export interface CompanyTimelineRead {
  available: boolean;
  projects: ProjectRow[];
  tasks: TimelineTaskRow[];
  deps: DepRow[];
}

/**
 * Les lectures nommées dont les routes du dashboard ont besoin, et rien
 * d'autre. Chacune correspond à ce qu'UNE route recueille en une fois ; le
 * calcul (agrégation, mise en forme de la réponse HTTP) reste sur le fil
 * principal, où il ne coûte rien.
 */
export interface ReadStore {
  /** `GET /api/costs` : toute la table `spend`, la plus ancienne d'abord. */
  spend(): Promise<SpendRead>;
  /** `GET /api/budgets` : `spend` et les plafonds appliqués, du même instantané. */
  budgets(): Promise<BudgetsRead>;
  /** `GET /api/company` : le tableau complet. */
  companyOverview(params: {
    openStatuses: readonly string[];
    includeCancelled: boolean;
    includeDone: boolean;
    doneLimit: number;
  }): Promise<CompanyOverviewRead>;
  /** `GET /api/agents/<agent>/now` : la tâche en cours et les deux fenêtres de dépense. */
  agentNow(params: {
    agent: string;
    statuses: readonly string[];
    dayStart: string;
    monthStart: string;
  }): Promise<AgentNowRead>;
  /** `GET /api/setup-status` : au moins une tâche est-elle assignée ? */
  setupStatus(): Promise<SetupStatusRead>;
  /** `GET /api/company/timeline`. */
  companyTimeline(params: { project: string | null; limit: number }): Promise<CompanyTimelineRead>;
  /**
   * Résolu quand le worker est chargé et prêt à lire. Le serveur l'attend
   * avant d'ouvrir son port : sinon la première requête paierait le démarrage
   * du fil et recevrait un 503 alors que rien n'est occupé.
   */
  ready(): Promise<void>;
  /** Arrête le worker. Idempotent. */
  close(): Promise<void>;
}

/**
 * Combien de temps un CLIENT attend une lecture avant de recevoir un 503.
 *
 * Ce n'est PAS un `busy_timeout` : le worker, lui, continue d'attendre son
 * verrou jusqu'aux 5 s de `DEFAULT_SQLITE_BUSY_TIMEOUT_MS`. Cette valeur-ci ne
 * borne que la requête en cours — l'ancien `busy_timeout` de 250 ms arrêtait le
 * processus entier, donc aussi `/api/me`, la console SSE et tout ce qui ne
 * lisait aucune base.
 *
 * 200 ms, et pas 250, parce que c'est la PART de la lecture dans une réponse
 * qui doit tenir sous 300 ms (le contrat que
 * `dashboard-sqlite-contention.test.ts` vérifie). Le reste — accepter la
 * connexion, router, authentifier, sérialiser — appartient à la requête et se
 * paie en plus. Régler la part sur la totalité laissait la réponse déborder de
 * ce qu'elle promettait dès que la machine était chargée, ce qui est
 * exactement l'erreur de raisonnement que ce lot corrige ailleurs : confondre
 * la durée d'un composant avec celle de l'ensemble qui le contient.
 */
export const DASHBOARD_READ_TIMEOUT_MS = 200;

/** Le `Retry-After` que porte le 503, en millisecondes. */
export const DASHBOARD_READ_RETRY_AFTER_MS = 1000;

/**
 * Plafond de lectures en vol. Le worker traite un message à la fois (SQLite
 * est synchrone) : sans plafond, une base tenue par un écrivain ferait grossir
 * la file jusqu'à la mémoire, chaque entrée expirant de toute façon.
 */
export const DASHBOARD_READ_QUEUE_MAX = 64;

/**
 * La lecture n'a pas répondu dans {@link DASHBOARD_READ_TIMEOUT_MS}.
 *
 * Rendue au client en 503 `Retry-After` — le MÊME 503 que le lot précédent
 * produisait pour un `SQLITE_BUSY`, parce que c'est la même chose vue du
 * navigateur : « la base est prise, redemande ». La différence est que cette
 * fois-ci le serveur n'a pas cessé de répondre pendant ce temps.
 */
export class ReadTimeoutError extends Error {
  readonly retryAfterMs = DASHBOARD_READ_RETRY_AFTER_MS;
  constructor(query: string) {
    super(`lecture « ${query} » : base occupee, reessayez`);
    this.name = 'ReadTimeoutError';
  }
}

/** Trop de lectures en vol : même réponse HTTP, autre cause. */
export class ReadQueueFullError extends Error {
  readonly retryAfterMs = DASHBOARD_READ_RETRY_AFTER_MS;
  constructor() {
    super('trop de lectures en attente : base occupee, reessayez');
    this.name = 'ReadQueueFullError';
  }
}

/**
 * Le fil de lecture a disparu (mort, ou arrêté par {@link WorkerReadStore.restart})
 * pendant que cette lecture y était.
 *
 * C'est une erreur TYPÉE, et pas l'`Error` anonyme qu'un `reject(new Error(...))`
 * produisait : une lecture perdue avec son fil est exactement aussi
 * « redemande » que les deux autres — le worker suivant est créé à la lecture
 * d'après —, mais un `Error` nu sortait en 500, c'est-à-dire en panne du
 * serveur, pour un incident dont la bonne réponse tient en un rechargement.
 */
export class ReadWorkerGoneError extends Error {
  readonly retryAfterMs = DASHBOARD_READ_RETRY_AFTER_MS;
  constructor(query: string, reason: string) {
    super(`lecture « ${query} » perdue : ${reason}`);
    this.name = 'ReadWorkerGoneError';
  }
}

/** Une lecture rendue en 503 par le serveur. */
export function isReadOverloadError(
  error: unknown,
): error is ReadTimeoutError | ReadQueueFullError | ReadWorkerGoneError {
  return (
    error instanceof ReadTimeoutError ||
    error instanceof ReadQueueFullError ||
    error instanceof ReadWorkerGoneError
  );
}

/** Un message du fil principal vers le worker. */
interface ReadRequest {
  id: string;
  query: string;
  params: unknown;
}

/** Une réponse du worker. */
type ReadReply =
  { id: string; rows: unknown } | { id: string; error: { name: string; message: string } };

interface Pending {
  query: string;
  resolve: (rows: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Ce que {@link WorkerReadStore} signale à son propriétaire. */
export interface ReadStoreEvents {
  /** Le worker est mort et a été relancé. Journalisé `readstore.worker.restarted`. */
  onWorkerRestarted?: (info: { reason: string; pending: number }) => void;
}

/**
 * L'implémentation : UN worker, une file bornée, un redémarrage si le worker
 * meurt.
 */
export class WorkerReadStore implements ReadStore {
  private readonly azizHome: string;
  private readonly events: ReadStoreEvents;
  private worker: Worker | undefined;
  private readonly pending = new Map<string, Pending>();
  private nextId = 0;
  private closed = false;
  private readyPromise: Promise<void> | undefined;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((error: Error) => void) | undefined;

  constructor(azizHome: string, events: ReadStoreEvents = {}) {
    this.azizHome = azizHome;
    this.events = events;
  }

  /**
   * Le point d'entrée du worker, résolu à côté de CE module.
   *
   * L'extension suit celle du module courant : en production le paquet tourne
   * sur son `dist/` (`.js`), et sous vitest il tourne sur les sources
   * (`.ts`), que Node 24 sait charger. Choisir l'une des deux en dur ferait
   * qu'un des deux mondes ne trouve pas son worker.
   */
  private workerEntry(): URL {
    const here = import.meta.url;
    return new URL(here.endsWith('.ts') ? './read-worker.ts' : './read-worker.js', here);
  }

  /** Voir {@link ReadStore.ready}. */
  ready(): Promise<void> {
    if (this.readyPromise === undefined) {
      this.readyPromise = new Promise<void>((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.ensureWorker();
    }
    return this.readyPromise;
  }

  private ensureWorker(): Worker {
    if (this.worker !== undefined) return this.worker;
    const worker = new Worker(this.workerEntry(), { workerData: { azizHome: this.azizHome } });
    worker.on('message', (reply: ReadReply) => {
      if ('ready' in reply) {
        this.resolveReady?.();
        return;
      }
      this.settle(reply);
    });
    // Les deux constats sont rapportés au MÊME worker : un fil qui meurt sur
    // une exception émet `'error'` PUIS `'exit'`, et sans cette identité les
    // deux passaient dans `onWorkerGone`, ce qui journalisait deux
    // `readstore.worker.restarted` pour une seule mort.
    worker.on('error', (error: Error) => {
      this.onWorkerGone(worker, error.message);
    });
    worker.on('exit', (code) => {
      this.onWorkerGone(worker, `sortie du worker (code ${String(code)})`);
    });
    // PAS de `worker.unref()`. Un worker déréférencé ne retient pas la boucle
    // d'événements : entre `ready()` et l'ouverture du port, il est le SEUL
    // handle du processus, qui se terminait donc en silence au milieu de
    // `start()` — `aziz dashboard` sortait sans rien imprimer, et la suite
    // Playwright s'en est aperçue là où aucun test unitaire ne pouvait le
    // voir (les leurs gardent un serveur écoutant). Le worker est une
    // dépendance vivante du serveur : c'est `close()` qui le termine, pas le
    // ramasse-miettes de la boucle.
    this.worker = worker;
    return worker;
  }

  private settle(reply: ReadReply): void {
    const pending = this.pending.get(reply.id);
    if (pending === undefined) return; // Déjà expirée : sa promesse est réglée.
    this.pending.delete(reply.id);
    clearTimeout(pending.timer);
    if ('error' in reply) {
      const error = new Error(reply.error.message);
      error.name = reply.error.name;
      pending.reject(error);
    } else {
      pending.resolve(reply.rows);
    }
  }

  /**
   * Le worker est mort. Toutes les lectures en vol sont perdues — on le dit,
   * plutôt que de les laisser expirer une par une sur un fil qui n'existe
   * plus — et le suivant est créé à la prochaine lecture.
   */
  private onWorkerGone(worker: Worker, reason: string): void {
    // Ni le worker courant (déjà constaté mort, ou remplacé), ni un worker
    // d'avant un `close()` : dans les deux cas la mort est déjà réglée.
    if (this.worker !== worker) return;
    this.worker = undefined;
    void worker.terminate().catch(() => undefined);
    const lost = this.pending.size;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new ReadWorkerGoneError(pending.query, reason));
    }
    if (this.closed) return;
    this.rejectReady?.(new Error(`worker de lecture indisponible : ${reason}`));
    // Le prochain `ready()` attendra le worker suivant, pas celui qui vient de
    // mourir.
    this.readyPromise = undefined;
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    this.events.onWorkerRestarted?.({ reason, pending: lost });
  }

  private run(query: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('ReadStore ferme'));
    if (this.pending.size >= DASHBOARD_READ_QUEUE_MAX) {
      return Promise.reject(new ReadQueueFullError());
    }
    const worker = this.ensureWorker();
    const id = String((this.nextId += 1));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ReadTimeoutError(query));
      }, DASHBOARD_READ_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { query, resolve, reject, timer });
      const message: ReadRequest = { id, query, params };
      worker.postMessage(message);
    });
  }

  async spend(): Promise<SpendRead> {
    return (await this.run('spend', {})) as SpendRead;
  }

  async budgets(): Promise<BudgetsRead> {
    return (await this.run('budgets', {})) as BudgetsRead;
  }

  async companyOverview(params: {
    openStatuses: readonly string[];
    includeCancelled: boolean;
    includeDone: boolean;
    doneLimit: number;
  }): Promise<CompanyOverviewRead> {
    return (await this.run('companyOverview', params)) as CompanyOverviewRead;
  }

  async agentNow(params: {
    agent: string;
    statuses: readonly string[];
    dayStart: string;
    monthStart: string;
  }): Promise<AgentNowRead> {
    return (await this.run('agentNow', params)) as AgentNowRead;
  }

  async setupStatus(): Promise<SetupStatusRead> {
    return (await this.run('setupStatus', {})) as SetupStatusRead;
  }

  async companyTimeline(params: {
    project: string | null;
    limit: number;
  }): Promise<CompanyTimelineRead> {
    return (await this.run('companyTimeline', params)) as CompanyTimelineRead;
  }

  /**
   * Arrêter le fil de lecture et en attendre un neuf.
   *
   * @internal Opération d'exploitation, sans route HTTP ni variable
   * d'environnement : le dashboard n'en a pas besoin (un worker qui meurt est
   * déjà remplacé tout seul), et l'exposer comme une porte dérobée serait
   * exactement ce que ce module refuse. Elle existe parce que c'est le SEUL
   * moyen honnête d'éprouver le chemin de mort du worker : `worker.terminate()`
   * est un vrai arrêt externe du fil, pas un simulacre, et il emprunte
   * exactement la suite `'exit'` → rejet des lectures en vol
   * ({@link ReadWorkerGoneError}) → `readstore.worker.restarted` → recréation.
   *
   * Le worker suivant est ATTENDU avant de rendre la main, pour la même raison
   * que {@link ready} existe : charger un module dans un fil neuf coûte bien
   * plus que les {@link DASHBOARD_READ_TIMEOUT_MS} qu'une lecture s'autorise.
   */
  async restart(): Promise<void> {
    const worker = this.worker;
    if (worker !== undefined) {
      // L'écouteur `'exit'` posé par `ensureWorker` a été enregistré avant
      // celui-ci, donc `onWorkerGone` a déjà réglé les lectures en vol quand
      // cette promesse se résout.
      const gone = new Promise<void>((resolve) => {
        worker.once('exit', () => {
          resolve();
        });
      });
      await worker.terminate();
      await gone;
    }
    await this.ready();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('ReadStore ferme'));
    }
    const worker = this.worker;
    this.worker = undefined;
    if (worker !== undefined) await worker.terminate();
  }
}
