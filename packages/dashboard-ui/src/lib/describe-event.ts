/**
 * `describeEvent` — turn one journal/watch event into a plain-French sentence.
 *
 * PORTED FROM `packages/web/src/page.ts` (the `EVENT_DESCRIBERS` /
 * `AMBIENT_LABELS` / `RETRO_SKIP_REASON_FR` / `WATCH_RESTART_REASON_FR` block,
 * ~lines 4792-5015), keeping every French string byte-for-byte so an event
 * still reads exactly as it did before the React migration.
 *
 * WHY IT EXISTS AT ALL: every event the server hands the dashboard arrives with
 * its payload already flattened into a TRUNCATED `JSON.stringify` string
 * (`WatchEventView.detail`, `JournalEventView.preview`). There is no live
 * object left to inspect client-side, and truncation can cut the JSON
 * mid-value. So this re-parses defensively and degrades in three steps: a
 * known describer, then a `clé : valeur` chip row, then the bare type — a curly
 * brace never reaches the screen outside the explicit "JSON brut" toggle.
 *
 * Two divergences from the original, both deliberate:
 *  - `restart.failed` delegated to `watch.restart.failed` by indexing the map
 *    from inside its own literal; here it calls a named function declared
 *    first, which is the same behaviour without the self-reference.
 *  - `budget.exceeded` shadowed the global `window` with a local `var window`;
 *    renamed to `windowLabel`.
 */
import { ageText, numOr, scalarText, shortId, TASK_STATUS_LABELS, usdText } from './format';

/** One `clé : valeur` pill rendered next to an event's title. */
export interface EventChip {
  key: string;
  value: string | number | boolean;
}

export interface EventDescription {
  title: string;
  chips: EventChip[];
  /** Exactly what the server sent, for the collapsed "JSON brut" panel. */
  raw: unknown;
}

type EventData = Record<string, unknown>;
type Describer = (d: EventData) => { title: string; chips?: EventChip[] };

/** The server's truncated JSON string (or an already-parsed object) back into an object, or `null`. */
function parseEventData(raw: unknown): EventData | null {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw as EventData;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as EventData)
      : null;
  } catch {
    return null;
  }
}

/** `d[key]` as a display string, or `fallback` when absent. */
function str(d: EventData, key: string, fallback = '—'): string {
  const v = d[key];
  if (v === null || v === undefined || v === '') return fallback;
  return scalarText(v);
}

/** `d[key]` as an optional string — used for the `d.error ? ' : ' + d.error : ''` idiom. */
function optStr(d: EventData, key: string): string | undefined {
  const v = d[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** `d[key]` as a number, or `null` when absent — distinguishes "0 ms" from "unknown". */
function optMs(d: EventData, key: string): number | null {
  const v = d[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const WATCH_RESTART_REASON_FR: Record<string, string> = {
  'died-within-60s': 'processus mort en moins de 60 s',
  'deploy-error': 'erreur de déploiement',
};

const RETRO_SKIP_REASON_FR: Record<string, string> = {
  'no builtin-sqlite memory': 'mémoire indisponible',
  busy: 'occupé',
};

/** Shared by `watch.restart.failed` and its `restart.failed` alias. */
function describeRestartFailed(d: EventData): { title: string } {
  const reason = optStr(d, 'reason');
  const label = (reason !== undefined ? WATCH_RESTART_REASON_FR[reason] : undefined) ?? reason;
  return {
    title:
      `Redémarrage échoué : ${label ?? 'raison inconnue'}` +
      ` · prochain essai dans ${ageText(numOr(d['backoffMs'], 0))}`,
  };
}

/**
 * `type -> (data) -> {title, chips?}`.
 *
 * Field names were verified against the real emitters (`agent-host/runtime.ts`,
 * `watch.ts`, `approval-gate.ts`, `company.ts`, `autonomy.ts`, `acquirer.ts`,
 * `journal.ts`) when the legacy page was written; this port preserves them.
 */
const EVENT_DESCRIBERS: Record<string, Describer> = {
  // Identité GitHub par agent (fail-closed). Aucun de ces événements ne porte
  // de jeton : seulement l'hôte visé, la raison, et la source qui a demandé.
  'github.identity.missing': (d) => ({
    title: "Aucune identité GitHub — l'agent ne peut pas pousser",
    chips: [{ key: 'source', value: str(d, 'source') }],
  }),
  'github.identity.machine_fallback': (d) => ({
    title: `Identité GitHub de la MACHINE utilisée (${str(d, 'env', 'AZIZ_ALLOW_MACHINE_GH')}) — développement local uniquement`,
    chips: [{ key: 'pour', value: str(d, 'for', 'session') }],
  }),
  'github.identity.setup_failed': (d) => ({
    title: "Préparation de l'identité git de l'agent en échec",
    chips: [{ key: 'erreur', value: str(d, 'error') }],
  }),
  // Lot « jeton hors de l'environnement du modèle » : le jeton d'installation
  // GitHub n'est plus une variable d'environnement de l'enfant, il est écrit
  // dans le `hosts.yml` 0600 propre à l'agent, réécrit à chaque tour parce
  // qu'un jeton d'App vit une heure. L'événement porte le CHEMIN et le mode,
  // jamais le jeton.
  'github.credential.installed': (d) => ({
    title: "Credential `gh` installée dans le répertoire de l'agent",
    chips: [
      { key: 'fichier', value: str(d, 'path') },
      { key: 'mode', value: str(d, 'mode', '0600') },
    ],
  }),
  'github.credential.failed': (d) => ({
    title: "Écriture de la credential `gh` en échec — l'agent reste déconnecté",
    chips: [{ key: 'erreur', value: str(d, 'error') }],
  }),
  // Le jeton d'abonnement Claude, remis sur le descripteur 3 (ADR-0016). Ces
  // deux événements disent QUE le jeton a été remis et par quel canal ; ils ne
  // portent jamais sa valeur.
  'token.served': (d) => ({
    title: `Jeton ${str(d, 'kind', 'claude')} remis au processus (hors environnement)`,
    chips: [{ key: 'canal', value: str(d, 'method', 'fd3') }],
  }),
  'token.serve_failed': (d) => ({
    title: `Remise du jeton ${str(d, 'kind', 'claude')} en échec — session refusée, aucun repli`,
    chips: [
      { key: 'canal', value: str(d, 'method', 'fd3') },
      { key: 'erreur', value: str(d, 'error') },
    ],
  }),
  'git.credential.served': (d) => ({
    title:
      d['served'] === true
        ? `Credential git servi à ${str(d, 'host')}`
        : `Credential git refusé (${str(d, 'reason')})`,
    chips: [
      { key: 'hôte', value: str(d, 'host', 'inconnu') },
      { key: 'opération', value: str(d, 'operation', 'get') },
    ],
  }),
  // Mémoire v2 (ADR-0008). Aucun de ces événements ne porte le CONTENU d'une
  // note — une note peut citer du texte écrit par quelqu'un d'autre — donc
  // rien à afficher ici au-delà de la portée, de la clé et des compteurs.
  'memory.recall': (d) => ({
    title: `Mémoire consultée · ${String(numOr(d['count'], 0))} note(s)`,
    chips: [{ key: 'portée', value: str(d, 'scope', 'toutes') }],
  }),
  'memory.forget': (d) => ({
    title: `Note oubliée · ${str(d, 'scope')}/${str(d, 'key')}`,
  }),
  'memory.forget.refused': (d) => ({
    title: `Oubli refusé · ${str(d, 'scope')}/${str(d, 'key')}`,
    chips: [{ key: 'raison', value: str(d, 'reason') }],
  }),
  'memory.context': (d) => ({
    title:
      `Rappel contextuel injecté · ${String(numOr(d['count'], 0))} note(s)` +
      ` · ~${String(numOr(d['approxTokens'], 0))} tokens`,
  }),
  'memory.consolidated': (d) => ({
    title:
      `Mémoire consolidée · ${str(d, 'scope')} · ` +
      `${String(numOr(d['duplicatesRemoved'], 0))} doublon(s), ` +
      `${String(numOr(d['evicted'], 0))} évincée(s)`,
    chips: [{ key: 'restantes', value: numOr(d['remaining'], 0) }],
  }),
  'memory.team.unavailable': (d) => ({
    title: "Mémoire d'équipe indisponible · l'agent continue avec la sienne",
    chips: [{ key: 'erreur', value: str(d, 'error') }],
  }),
  'memory.team.denied': (d) => ({
    title: `Écriture en mémoire d'équipe refusée · ${str(d, 'key')}`,
    chips: [{ key: 'statut', value: str(d, 'status') }],
  }),
  'memory.team.blocked': (d) => ({
    title: `Écriture en mémoire d'équipe bloquée · ${str(d, 'key')}`,
    chips: [{ key: 'raison', value: str(d, 'reason') }],
  }),
  'host.started': (d) => ({
    title:
      `Hôte démarré · mode ${d['mode'] === 'channel' ? 'Slack' : 'idle'}` +
      ` · ${String(numOr(d['requeued'], 0))} message(s) requeué(s)`,
  }),
  'host.stopped': () => ({ title: 'Hôte arrêté' }),
  'watch.started': (d) => ({
    title:
      `Superviseur démarré · toutes les ${ageText(numOr(d['intervalMs'], 0))}` +
      ` · ${String(Array.isArray(d['agents']) ? d['agents'].length : 0)} agent(s)`,
  }),
  'watch.stopped': (d) => {
    const reason = optStr(d, 'reason');
    return { title: `Superviseur arrêté${reason !== undefined ? ` · ${reason}` : ''}` };
  },
  'watch.restarted': (d) => {
    const pid = d['pid'];
    const pidText = scalarText(pid);
    return {
      title: `Redémarré par le superviseur · pid ${pidText} · tentative ${String(numOr(d['attempt'], 0))}`,
    };
  },
  'lock.legacy_format': (d) => ({
    title: `Verrou à l'ancien format (entier nu) · pid ${str(d, 'pid')}`,
    chips: [{ key: 'fichier', value: str(d, 'path', 'inconnu') }],
  }),
  'readstore.worker.restarted': (d) => ({
    title: `Fil de lecture du dashboard relancé · ${str(d, 'reason')}`,
    chips: [{ key: 'lectures perdues', value: numOr(d['pending'], 0) }],
  }),
  'watch.restart.failed': describeRestartFailed,
  'restart.failed': describeRestartFailed,
  'watch.unhealthy': (d) => {
    const journal = optMs(d, 'journalAgeMs');
    const heartbeat = optMs(d, 'heartbeatAgeMs');
    return {
      title:
        `Hôte en mauvaise santé · journal ${ageText(journal)}` +
        ` · battement ${ageText(heartbeat)}`,
    };
  },
  // Workflows (lot 2). The engine journals ids, statuses, durations and
  // costs — never the text of a step — so every describer below is built
  // from those alone.
  'workflow.registry.loaded': (d) => ({
    title: `Registre des workflows chargé · ${String(numOr(d['count'], 0))} définition(s)`,
  }),
  'workflow.registry.reloaded': (d) => ({
    title: `Registre des workflows rechargé · ${String(numOr(d['count'], 0))} définition(s)`,
  }),
  'workflow.run.created': (d) => ({
    title: `Run créé · ${str(d, 'workflow')}`,
    chips: [
      { key: 'run', value: shortId(str(d, 'run')) },
      { key: 'déclencheur', value: str(d, 'trigger') },
    ],
  }),
  'workflow.run.started': (d) => ({
    title: `Run démarré · ${str(d, 'workflow')}`,
    chips: [{ key: 'run', value: shortId(str(d, 'run')) }],
  }),
  'workflow.run.succeeded': (d) => ({
    title: `Run réussi · ${str(d, 'workflow')} · ${usdText(d['costUsd'])}`,
    chips: [{ key: 'durée', value: ageText(numOr(d['durationMs'], 0)) }],
  }),
  'workflow.run.failed': (d) => {
    const error = optStr(d, 'error');
    return {
      title: `Run échoué · ${str(d, 'workflow')}${error !== undefined ? ` : ${error}` : ''}`,
      chips: [{ key: 'durée', value: ageText(numOr(d['durationMs'], 0)) }],
    };
  },
  'workflow.run.blocked': (d) => ({ title: `Run bloqué · ${str(d, 'workflow')}` }),
  'workflow.run.cancelled': (d) => ({
    title: `Run annulé · ${str(d, 'workflow')}`,
    chips: [{ key: 'raison', value: str(d, 'reason') }],
  }),
  'workflow.run.skipped': (d) => ({
    title: `Run sauté · ${str(d, 'workflow')} · concurrence atteinte`,
    chips: [{ key: 'en cours', value: numOr(d['active'], 0) }],
  }),
  'workflow.run.missed': (d) => ({
    title: `Passage manqué · ${str(d, 'workflow')} · ${String(numOr(d['occurrences'], 0))} occurrence(s) sautée(s)`,
  }),
  'workflow.run.caught_up': (d) => ({
    title: `Passage rattrapé · ${str(d, 'workflow')} (une seule fois)`,
    chips: [{ key: 'run', value: shortId(str(d, 'run')) }],
  }),
  'workflow.step.ready': (d) => ({ title: `Étape prête · ${str(d, 'step')}` }),
  'workflow.step.started': (d) => ({
    title: `Étape démarrée · ${str(d, 'step')} (${str(d, 'type')})`,
    chips: [{ key: 'essai', value: numOr(d['attempt'], 1) }],
  }),
  'workflow.step.succeeded': (d) => ({
    title: `Étape réussie · ${str(d, 'step')}`,
    chips: [{ key: 'durée', value: ageText(numOr(d['durationMs'], 0)) }],
  }),
  'workflow.step.failed': (d) => {
    const error = optStr(d, 'error');
    return {
      title: `Étape échouée · ${str(d, 'step')}${error !== undefined ? ` : ${error}` : ''}`,
      chips: d['retrying'] === true ? [{ key: 'nouvelle tentative', value: 'oui' }] : [],
    };
  },
  'workflow.step.skipped': (d) => ({
    title: `Étape sautée · ${str(d, 'step')} · condition "when" fausse`,
  }),
  'workflow.step.waiting': (d) => ({
    title: `Étape en attente · ${str(d, 'step')} (${str(d, 'reason')})`,
  }),
  'workflow.step.timeout': (d) => ({
    title: `Délai du run dépassé · ${ageText(numOr(d['elapsedMs'], 0))}`,
    chips: [{ key: 'suspension déduite', value: ageText(numOr(d['suspendedMs'], 0)) }],
  }),
  'workflow.step.unsupported': (d) => ({
    title: `Type d'étape non disponible · ${str(d, 'type')}`,
    chips: [{ key: 'étape', value: str(d, 'step') }],
  }),
  'workflow.ask.invalid': (d) => ({
    title:
      d['retrying'] === true
        ? `Réponse non conforme · ${str(d, 'step')} · l'agent est relancé une fois`
        : `Réponse non conforme · ${str(d, 'step')} · étape en échec`,
    chips: [
      { key: 'workflow', value: str(d, 'workflow') },
      {
        key: 'erreurs',
        value: Array.isArray(d['errors']) ? d['errors'].map(String).join(' ; ') : '—',
      },
    ],
  }),
  'workflow.approval.resolved': (d) => ({
    title: `Approbation ${
      d['status'] === 'approved' ? 'accordée' : d['status'] === 'rejected' ? 'refusée' : 'expirée'
    } · ${str(d, 'step')}`,
    chips: [
      { key: 'workflow', value: str(d, 'workflow') },
      { key: 'destinataire', value: str(d, 'to') },
      { key: 'par', value: str(d, 'by') },
    ],
  }),
  // Journaled by an agent HOST, not by the engine: it is the agent's side of
  // an `ask` (the question landed in its inbox, the answer went back out).
  'workflow.ask.received': (d) => ({
    title: `Question de workflow reçue · ${str(d, 'correlationId')}`,
    chips: [{ key: 'mise en file', value: d['queued'] === true ? 'oui' : 'déjà connue' }],
  }),
  'workflow.reply': (d) => ({
    title: `Réponse envoyée au workflow · ${str(d, 'correlationId')}`,
  }),
  // Modèle de menaces M4 : une réponse ne répond qu'à une question posée, et
  // une seule fois. Un refus ici veut dire « personne n'a posé cette
  // question », ce qui est soit un rejeu, soit une tentative d'écriture.
  'workflow.reply.rejected': (d) => ({
    title: `Réponse de workflow REFUSÉE · ${str(d, 'correlationId')}`,
    chips: [{ key: 'raison', value: str(d, 'reason') }],
  }),
  'workflow.runs.purged': (d) => ({
    title: `Runs de workflow purgés · ${str(d, 'removed')} supprimé(s)`,
    chips: [{ key: 'rétention', value: `${str(d, 'retentionDays')} j` }],
  }),
  'workflow.approval.notified': (d) => ({
    title: `Approbation de workflow transmise à un humain · ${str(d, 'approvalId')}`,
  }),
  'workflow.approval.decided': (d) => ({
    title: `Approbation de workflow décidée · ${str(d, 'status')}`,
    chips: [{ key: 'id', value: str(d, 'approvalId') }],
  }),
  'workflow.budget.blocked': (d) => ({
    title:
      `Workflow bloqué (budget ${d['scope'] === 'global' ? 'mensuel global' : 'du run'}) · ` +
      `${usdText(d['spentUsd'])} pour un plafond de ${usdText(d['capUsd'])}`,
    chips: [{ key: 'workflow', value: str(d, 'workflow') }],
  }),
  'workflow.circuit_open': (d) => ({
    title: `Workflow désactivé · ${String(numOr(d['failures'], 0))} runs en échec consécutifs`,
    chips: [{ key: 'workflow', value: str(d, 'workflow') }],
  }),
  'workflow.resume': (d) => ({
    title: `Étapes reprises après redémarrage · ${String(Array.isArray(d['steps']) ? d['steps'].length : 0)}`,
  }),
  'session.start': (d) => ({ title: d['resumed'] ? 'Session reprise' : 'Session démarrée' }),
  'session.done': () => ({ title: 'Session terminée' }),
  'session.failed': (d) => {
    const detail = optStr(d, 'error') ?? optStr(d, 'reason');
    return { title: `Session échouée${detail !== undefined ? ` : ${detail}` : ''}` };
  },
  'session.error': (d) => {
    const detail = optStr(d, 'error');
    return { title: `Erreur de session${detail !== undefined ? ` : ${detail}` : ''}` };
  },
  'session.usage': (d) => ({ title: `Tour terminé · ${usdText(d['costUsd'])}` }),
  'session.rate_limited': () => ({ title: 'Limite de débit Claude atteinte' }),
  'session.timeout.paused': () => ({ title: 'Session mise en pause (inactivité)' }),
  'session.timeout.resumed': (d) => ({
    title: `Session reprise après ${ageText(numOr(d['waitedMs'], 0))}`,
  }),
  // Lot « Console temps réel » : l'onglet Console rend une ligne de journal
  // par `describeEvent`, exactement comme l'onglet Activité, pour que les deux
  // surfaces racontent la même chose. Les familles ci-dessous étaient
  // atteignables mais sans phrase — elles retombaient sur leur type brut, ce
  // qui est lisible dans une chronologie et illisible dans un flux continu.
  'session.text': (d) => ({
    // Le journal ne porte QUE la longueur du texte (jamais le texte, qui vit
    // dans la console de session) : c'est donc ce qu'on annonce.
    title: `Texte produit · ${String(numOr(d['textLength'], 0))} caractères`,
  }),
  'session.bound': (d) => ({
    title: 'Fil lié à la session',
    chips: [{ key: 'session', value: shortId(d['sessionId']) }],
  }),
  'session.secrets.injected': (d) => ({
    // Avant le lot « jeton hors de l'environnement », cette ligne comptait des
    // NOMS de variables d'environnement. Il n'y en a plus : ce qu'on annonce
    // désormais, ce sont les CANAUX par lesquels les identifiants ont été
    // remis (`claude:fd3`, `github:gh_config_dir`).
    title: `Identifiants remis · ${
      Array.isArray(d['channels']) ? d['channels'].join(', ') : 'aucun'
    }`,
  }),
  'session.secrets.failed': (d) => {
    const detail = optStr(d, 'error');
    return { title: `Injection des secrets échouée${detail !== undefined ? ` : ${detail}` : ''}` };
  },
  'message.acknowledged': () => ({ title: 'Message accusé de réception' }),
  'mail.sent': (d) => ({ title: 'Courriel envoyé', chips: [{ key: 'à', value: str(d, 'to') }] }),
  'mail.message.out': (d) => ({
    title: 'Courriel sortant',
    chips: [{ key: 'à', value: str(d, 'to') }],
  }),
  'mail.send.blocked': (d) => {
    const reason = optStr(d, 'reason');
    return { title: `Envoi de courriel bloqué${reason !== undefined ? ` : ${reason}` : ''}` };
  },
  'mail.send.denied': (d) => {
    const reason = optStr(d, 'reason');
    return { title: `Envoi de courriel refusé${reason !== undefined ? ` : ${reason}` : ''}` };
  },
  'tool.call': (d) => ({ title: `Outil ${str(d, 'tool')}` }),
  'tool.result': (d) => ({
    title: `Résultat ${str(d, 'tool')} · ${d['ok'] ? 'ok' : 'erreur'}`,
  }),
  'approval.requested': (d) => ({ title: `Approbation demandée · ${str(d, 'tool')}` }),
  'approval.granted': (d) => {
    const by = optStr(d, 'by');
    return {
      title: `Approbation accordée · ${str(d, 'tool')}${by !== undefined ? ` · par ${by}` : ''}`,
    };
  },
  'approval.denied': (d) => {
    const by = optStr(d, 'by');
    return {
      title: `Approbation refusée · ${str(d, 'tool')}${by !== undefined ? ` · par ${by}` : ''}`,
    };
  },
  'approval.expired': (d) => ({ title: `Approbation expirée · ${str(d, 'tool')}` }),
  'message.in': () => ({ title: 'Message reçu' }),
  'message.duplicate': () => ({ title: 'Message dupliqué (ignoré)' }),
  'message.ignored_foreign_thread': () => ({ title: 'Message ignoré (fil étranger)' }),
  'slack.message.out': () => ({ title: 'Message Slack envoyé' }),
  'company.task.status': (d) => {
    const from = str(d, 'from');
    const to = str(d, 'to');
    return {
      title:
        `Tâche ${shortId(d['task'])} : ${TASK_STATUS_LABELS[from] ?? from}` +
        ` → ${TASK_STATUS_LABELS[to] ?? to}`,
    };
  },
  'company.task.updated': (d) => ({ title: `Tâche ${shortId(d['task'])} mise à jour` }),
  'company.task.due': (d) => {
    const to = d['to'];
    return {
      title:
        to === null || to === undefined || to === ''
          ? `Tâche ${shortId(d['task'])} : échéance retirée`
          : `Tâche ${shortId(d['task'])} : échéance ${scalarText(to).slice(0, 10)}`,
    };
  },
  'company.task.overdue': (d) => ({
    title: `Tâche ${shortId(d['task'])} en retard (échéance ${str(d, 'due_at').slice(0, 10)})`,
    chips: [{ key: 'assigné', value: str(d, 'assignee', 'non assignée') }],
  }),
  'company.task.blocked_by': (d) => ({
    title: `Tâche ${shortId(d['task'])} bloquée par ${shortId(d['blocked_by'])}`,
  }),
  'company.task.unblocked_by': (d) => ({
    title: `Tâche ${shortId(d['task'])} : dépendance ${shortId(d['blocked_by'])} retirée`,
  }),
  'company.task.unblocked': (d) => ({
    title: `Tâche ${shortId(d['task'])} débloquée (${shortId(d['blocked_by'])} terminée)`,
  }),
  'company.spend.recorded': (d) => ({ title: `Dépense enregistrée · ${usdText(d['usd'])}` }),
  'autonomy.task.enqueued': (d) => ({
    title: `Tâche mise en file (autonomie) · priorité ${String(numOr(d['priority'], 0))}`,
  }),
  'budget.exceeded': (d) => {
    const raw = d['window'];
    const windowLabel =
      raw === 'day'
        ? 'jour'
        : raw === 'month'
          ? 'mois'
          : typeof raw === 'string' && raw
            ? raw
            : '—';
    return {
      title: `Plafond ${windowLabel} atteint : ${usdText(d['spentUsd'])} / ${usdText(d['capUsd'])}`,
    };
  },
  // Lot « P1 produit » §1 — le franchissement d'un seuil, distinct de
  // `budget.exceeded` : celui-ci dit « la dépense vient de passer 80 % »,
  // l'autre dit « un tour a été refusé faute de budget », ce qui arrive plus
  // tard, à la prochaine sollicitation.
  'budget.threshold': (d) => {
    const raw = d['window'];
    const windowLabel = raw === 'day' ? 'jour' : raw === 'month' ? 'mois' : scalarText(raw);
    const threshold = numOr(d['threshold'], 0);
    return {
      title:
        `Seuil de budget ${windowLabel} franchi : ${String(Math.round(threshold * 100))} %` +
        ` · ${usdText(d['spentUsd'])} / ${usdText(d['capUsd'])}`,
    };
  },
  'budget.threshold.failed': (d) => ({
    title: 'Contrôle des seuils de budget en échec',
    chips: [{ key: 'erreur', value: str(d, 'error') }],
  }),
  'task.circuit_opened': (d) => ({
    title:
      `Disjoncteur ouvert · tâche ${shortId(d['taskId'])}` +
      ` · ${String(numOr(d['failures'], 0))} échec(s)`,
  }),
  // Lot « Sauvegarde, restauration, mise a jour » : les evenements de
  // `backup-audit.ndjson`. Ils ne viennent d'aucun agent -- l'acteur est
  // `backup` -- mais ils s'affichent dans le meme flux que les autres, et un
  // operateur doit pouvoir lire "d'ou vient cette archive" sans ouvrir le JSON.
  'backup.created': (d) => ({
    title: `Sauvegarde creee${d['encrypted'] === true ? ' (chiffree)' : ''}`,
    chips: [
      { key: 'archive', value: str(d, 'archive') },
      { key: 'fichiers', value: numOr(d['files'], 0) },
      { key: 'chiffree', value: d['encrypted'] === true },
    ],
  }),
  'backup.scheduled': (d) => ({
    title: 'Sauvegarde planifiee executee',
    chips: [
      { key: 'archive', value: str(d, 'archive') },
      { key: 'retention', value: numOr(d['keep'], 0) },
      { key: 'supprimees', value: Array.isArray(d['removed']) ? d['removed'].length : 0 },
    ],
  }),
  'backup.failed': (d) => ({
    title: 'Sauvegarde planifiee EN ECHEC',
    chips: [{ key: 'raison', value: str(d, 'reason') }],
  }),
  'backup.restored': (d) => ({
    title: `Restauration depuis une archive du ${str(d, 'archiveCreatedAt')}`,
    chips: [
      { key: 'archive', value: str(d, 'archive') },
      { key: 'fichiers', value: numOr(d['files'], 0) },
      { key: 'version', value: str(d, 'archiveVersion') },
    ],
  }),
  'upgrade.started': (d) => ({
    title: `Mise a jour vers ${str(d, 'targetTag')}`,
    chips: [{ key: 'depuis', value: str(d, 'fromVersion') }],
  }),
  'upgrade.completed': (d) => ({
    title: `Mise a jour terminee · ${str(d, 'targetTag')}`,
    chips: [{ key: 'migrations', value: numOr(d['migrations'], 0) }],
  }),
  'upgrade.failed': (d) => ({
    title: 'Mise a jour EN ECHEC (retour a la version precedente)',
    chips: [
      { key: 'raison', value: str(d, 'reason') },
      { key: 'sauvegarde', value: str(d, 'backup') },
    ],
  }),
  'journal.rotated': (d) => {
    const reason = optStr(d, 'reason');
    return { title: `Journal archivé${reason !== undefined ? ` · ${reason}` : ''}` };
  },
  // Modèle de menaces C2 : une trame présentée sur l'autre moitié du
  // protocole. Côté `model`, c'est le modèle qui tend la main vers la
  // gouvernance ; côté `operator`, c'est un client resté sur l'ancien jeton.
  'socket.forbidden': (d) => ({
    title: `Trame refusée sur le socket hôte · ${str(d, 'kind')}`,
    chips: [{ key: 'jeton', value: str(d, 'principal') }],
  }),
  // Modèle de menaces H4 : le verdict du fournisseur dit que ce mail n'est
  // pas celui qu'il prétend être — ou n'en portait aucun.
  'mail.unauthenticated_sender': (d) => ({
    title: `Mail NON authentifié, ignoré · ${str(d, 'from')}`,
    chips: [
      {
        key: 'raison',
        value:
          d['reason'] === 'missing_header' ? "aucun en-tête d'authentification" : 'verdict négatif',
      },
      { key: 'dmarc', value: optStr(d, 'dmarc') ?? '—' },
      { key: 'dkim', value: optStr(d, 'dkim') ?? '—' },
      { key: 'spf', value: optStr(d, 'spf') ?? '—' },
    ],
  }),
  // Modèle de menaces H5 : la ligne d'audit d'un mail soumis à approbation.
  // Elle porte l'enveloppe et une empreinte du corps — de quoi prouver plus
  // tard QUEL texte a été soumis, jamais de quoi le relire.
  'mail.send.requested': (d) => ({
    title: `Mail soumis à approbation · ${str(d, 'to')}`,
    chips: [
      { key: 'objet', value: str(d, 'subject') },
      { key: 'longueur', value: `${str(d, 'bodyLength')} car.` },
      { key: 'sha256', value: str(d, 'bodySha256').slice(0, 12) },
    ],
  }),
  'skill.acquired': (d) => ({ title: `Compétence acquise · ${str(d, 'name')}` }),
  'skill.scanned': (d) => {
    const name = optStr(d, 'name');
    return { title: `Compétence scannée${name !== undefined ? ` · ${name}` : ''}` };
  },
  'policy.violation.detected': (d) => {
    const rule = optStr(d, 'rule');
    return {
      title: `Violation de politique détectée${rule !== undefined ? ` · règle ${rule}` : ''}`,
    };
  },

  // Lot « P1 produit » — les mutations admin qui n'existaient pas encore.
  // Elles tomberaient sinon dans le repli générique `admin.` plus bas, qui
  // affiche le type brut : lisible, mais pas français.
  'admin.persona.restored': (d) => ({
    title: `Prompt système restauré · version ${str(d, 'version')}`,
  }),
  'admin.dashboard.token.rotated': () => ({
    title: 'Jeton du dashboard renouvelé — l’ancienne URL ne fonctionne plus',
  }),

  // Lot « Utilisateurs & rôles ». `agent` porte l'id du compte visé (l'audit
  // n'a qu'un champ « cible »), `name` son nom lisible : c'est le nom qu'un
  // humain relit six mois plus tard, pas l'identifiant.
  'admin.users.created': (d) => ({
    title: `Utilisateur créé · ${str(d, 'name')} (${str(d, 'role')})`,
    chips: [{ key: 'id', value: str(d, 'agent') }],
  }),
  'admin.users.rotated': (d) => ({
    title: `Jeton renouvelé · ${str(d, 'name')} — son ancien jeton ne fonctionne plus`,
  }),
  'admin.users.disabled': (d) => ({
    title: `Utilisateur désactivé · ${str(d, 'name')}`,
  }),
  'admin.users.enabled': (d) => ({
    title: `Utilisateur réactivé · ${str(d, 'name')}`,
  }),
  'admin.users.role': (d) => ({
    title: `Rôle modifié · ${str(d, 'name')} est désormais ${str(d, 'role')}`,
  }),
  'admin.forbidden.refused': (d) => ({
    title: 'Action refusée · droits insuffisants',
    chips: [{ key: 'motif', value: str(d, 'reason') }],
  }),
  'admin.alerts.acked': (d) => ({
    title: `Alertes acquittées · ${String(numOr(d['acked'], 0))} sur ${String(numOr(d['requested'], 0))}`,
  }),
  'admin.memory.note': (d) => ({
    title: `Note écrite à la main · ${str(d, 'scope')}/${str(d, 'key')}`,
    chips: [{ key: 'caractères', value: numOr(d['chars'], 0) }],
  }),
  'admin.budget.set': (d) => ({
    title:
      `Plafonds appliqués · jour ${usdText(d['perDayUsd'])}` +
      ` · mois ${usdText(d['perMonthUsd'])} · tâche ${usdText(d['perTaskUsd'])}`,
  }),
  'admin.budget.sync': (d) => ({
    title:
      `Plafonds déclarés appliqués · jour ${usdText(d['perDayUsd'])}` +
      ` · mois ${usdText(d['perMonthUsd'])}`,
  }),
  'admin.budget.unset': () => ({
    title: 'Plafonds retirés — l’agent n’est plus contraint à l’exécution',
  }),

  // Lot « Prompt → Workflow ». `agent` porte l'agent qui a rédigé. La DEMANDE
  // n'est jamais journalisée : seule sa longueur l'est, parce qu'une phrase
  // d'opérateur porte des noms et des adresses et que l'audit est lisible par
  // quiconque peut lire l'audit.
  'admin.workflows.draft': (d) => ({
    title: `Workflow rédigé par un agent · ${str(d, 'agent')}`,
    chips: [
      { key: 'caractères demandés', value: numOr(d['promptLength'], 0) },
      { key: 'valide', value: d['valid'] === true },
      { key: 'reprise', value: d['retried'] === true },
    ],
  }),
};

const AMBIENT_LABELS: Record<string, string> = {
  'ambient.skipped_throttle': 'Message ambiant ignoré (débit)',
  'ambient.skipped_budget': 'Message ambiant ignoré (budget)',
  'ambient.judge.error': 'Erreur de jugement ambiant',
  'ambient.malformed': 'Réponse ambiante malformée',
  'ambient.pass': 'Message ambiant : aucune réponse',
  'ambient.interjected': 'Intervention ambiante',
};

/** Every top-level scalar field of `data`, as chips — the fallback for an unrecognized type. */
function scalarChipsFromData(data: EventData): EventChip[] {
  const chips: EventChip[] = [];
  for (const key of Object.keys(data)) {
    const v = data[key];
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      chips.push({ key, value: v });
    }
  }
  return chips;
}

/** Retro events share one prefix but no common payload, so they get their own branch. */
function describeRetro(type: string, parsed: EventData): string {
  if (type === 'retro.done') {
    const lessons = parsed['lessons'];
    const cost = parsed['costUsd'];
    return (
      'Rétro terminée' +
      (typeof lessons === 'number' ? ` · ${String(lessons)} leçon(s)` : '') +
      (typeof cost === 'number' ? ` · ${usdText(cost)}` : '')
    );
  }
  if (type === 'retro.failed') {
    const error = optStr(parsed, 'error');
    return `Rétro échouée${error !== undefined ? ` : ${error}` : ''}`;
  }
  if (type === 'retro.skipped') {
    const reason = optStr(parsed, 'reason');
    const label = reason !== undefined ? (RETRO_SKIP_REASON_FR[reason] ?? reason) : undefined;
    return `Rétro ignorée${label !== undefined ? ` · ${label}` : ''}`;
  }
  if (type === 'retro.skipped_budget') return 'Rétro ignorée (budget)';
  return `Rétro : ${type.slice(6)}`;
}

/**
 * The whole point of this module: `(type, data)` in, a French sentence plus
 * chips plus the untouched raw payload out.
 *
 * `data` is whatever the server sent — normally its truncated JSON string.
 */
export function describeEvent(type: string, data: unknown): EventDescription {
  const parsed = parseEventData(data);
  if (parsed === null) {
    // Unparseable (or truncated mid-value): no chips; the raw text is still
    // reachable through the "JSON brut" toggle.
    return { title: type, chips: [], raw: data };
  }

  const describer = EVENT_DESCRIBERS[type];
  if (describer) {
    try {
      const r = describer(parsed);
      return { title: r.title, chips: r.chips ?? [], raw: data };
    } catch {
      // Fall through to the generic paths below rather than blanking a row.
    }
  }

  const ambient = AMBIENT_LABELS[type];
  if (ambient !== undefined) {
    return { title: ambient, chips: scalarChipsFromData(parsed), raw: data };
  }
  if (type.startsWith('retro.')) {
    return { title: describeRetro(type, parsed), chips: [], raw: data };
  }
  if (type.startsWith('admin.')) {
    return {
      title: `Admin : ${optStr(parsed, 'action') ?? type.slice(6)}`,
      chips: scalarChipsFromData(parsed),
      raw: data,
    };
  }
  // Unrecognized type: the type string is the title, every scalar becomes a chip.
  return { title: type, chips: scalarChipsFromData(parsed), raw: data };
}

/** Compact display form for a chip value: paths tail-shortened, long ids elided, all with a full-text `title`. */
export function eventChipValueText(value: string | number | boolean): {
  text: string;
  title?: string;
} {
  if (typeof value === 'boolean') return { text: value ? 'oui' : 'non' };
  if (typeof value === 'number') return { text: String(value) };
  const v = value;
  if (v.includes('/') && v.length > 24) {
    const segments = v.split('/').filter((s) => s.length > 0);
    return { text: `…/${segments.slice(-2).join('/')}`, title: v };
  }
  if (v.length > 20 && /^[A-Za-z0-9._-]+$/.test(v)) return { text: shortId(v), title: v };
  return v.length > 60 ? { text: `${v.slice(0, 60)}…`, title: v } : { text: v };
}

/** The raw payload as pretty text for the collapsed "JSON brut" panel. */
export function eventRawText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}
