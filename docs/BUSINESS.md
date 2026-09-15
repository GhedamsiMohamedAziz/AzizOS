# BUSINESS — Modèle open core

AZIZ est construit sur un modèle open core : le runtime complet (CLI, daemon, agent-host, gouvernance, journal immuable) reste open source sous MIT ; la valeur commerciale réside dans un plan de contrôle hébergé multi-serveurs et un écosystème de templates curés.

## Ce qui reste open source (MIT)

- **CLI `aziz`** — création d'agents, tâches, approbations, observabilité locale
- **Agent-host** — conteneur par agent, inbox, sessions, politique, mémoire, journal HMAC
- **Daemon `azizd`** — supervision locale, Company OS (objectives → projects → tasks), budgets, approbations
- **@aziz/company** — modèle de données immuable, SQLite + WAL, ledger des coûts
- **@aziz/core** — vault age, journal tamper-evident NDJSON, moteur de politique (deny > ask > auto)
- **@aziz/memory** — recall sémantique FTS5, digest pour démarrage session
- **@aziz/evals** — suite d'évaluation reproductible, checks structurés, plafond de coût dur
- **Dashboard web local** — 127.0.0.1 LECTURE SEULE, HTML/CSS/JS vanilla inline, polling fetch (pas de WebSocket)
- **Templates et playbooks** — 4 rôles initiaux (engineer, problem-solver, pm, support), agent.yaml v2 stricte, schéma Zod
- **Playbooks** — exemples d'acquisition de skills, workflow d'approbation, integration Slack Bolt

## Ce qui reste à construire — offre payante

**Statut : zéro ligne de code payant n'existe en production — tous les éléments ci-dessous sont en conception ou proto.**

### Plan de contrôle multi-serveurs

- **Vue d'ensemble d'équipe** — agréger l'état de N agents distribués sur plusieurs VPS, dashboard centralisé
- **Graphe d'organisation web** — afficher les rôles, les responsabilités, la provenance d'une décision ; lien vers GitHub et Slack
- **Historique multi-agent** — journal d'audit centralisé, recherche cross-agent, timeline visuelle

### Marketplace de templates et skills curés

- **Catalogue d'équipe** — templates de rôles validés, skills acquérables pré-testées (Salesforce, Jira, PagerDuty), avec coûts mesurés par type de tâche
- **Marketplace d'évaluations** — suites d'eval partagées (pré-production QA, déploiement autonome, refactoring)

### Authentification et audit multi-tenant

- **SSO** — fédération via Okta, Azure AD, ou OAuth générique par équipe
- **Export d'audit** — télémétrie structurée sur événements d'agents (CSV, JSON, Datadog), compliance SIEM
- **Comptes Claude d'équipe** — facturation consolidée multi-agent sur un compte Anthropic partagé (vs. actuellement : abonnement Claude personnel par développeur)

### Fonctionnalités d'équipe précoces

- Approbations inter-agents asynchrones
- Répartition de tâches autonome (claim sans humain)
- Intégration SSO + RBAC multi-tenant

## Cible utilisateur (ICP) — [HYPOTHÈSE]

Aucun client externe n'a encore utilisé AZIZ : le profil ci-dessous est une hypothèse de
travail, pas une observation de marché.

Fondateurs techniques et équipes produit 2–30 personnes :

- Vivent dans **GitHub et Slack** (pas de CRM ni ERP)
- Gèrent le code source directement (pas de layer DevOps opaque)
- Cherchent à automatiser : PR de refactor, analyses financières, triage de support, déploiements
- Acceptent de garder le runtime sur leur infrastructure
- Ont un abonnement **Claude d'équipe** (Claude Pro pour chaque dev, ou futur compte d'équipe)

### Cas d'usage réel — preuve

La seule exécution multi-agents archivée est la démo de fin de phase 5 (robin, rôle
finance/analyse ; sam, rôle dev) : demande → analyse chiffrée → tâche assignée → PR
réelle → coût rapporté, sortie 0.

- **Coût total de cette exécution : 0,51 $** (robin 0,28 $, sam 0,23 $ ; ledger et journaux
  concordent, aucun `ECART`) — [MESURÉ, phase 5](plans/phase-5.md)
- Le rythme quotidien d'une équipe d'agents (nombre de tours, PR par jour, dépense
  journalière) n'est **pas** archivé : aucun chiffre de « coût par journée » n'est publié ici
  tant qu'un relevé vérifiable n'existe pas.

### Preuves d'activation

Métrique d'activation minimum (chaque étape doit arriver pour la suivante) :

1. **Agent créé** → CLI `aziz agent create` exécuté
2. **Premier chat** → `aziz chat` est allé jusqu'à réponse
3. **Première tâche exécutée** → `aziz deploy --local` a lancé autonome, journal enregistre `session.done`
4. **Première PR mergée** → GitHub webhook retour, commit signé par l'agent
5. **Coût mesuré** → `aziz cost --verify` sort un chiffre > 0, pas d'écart ledger/journal

Instrumentation : journal d'audit local (NDJSON HMAC + chaîne de hash). Aucune télémétrie produit centralisée (opt-in spec → non livrée phase 6 : surface d'attaque minimale).

## Prix proposé — HYPOTHÈSE

Modèle : **par agent actif par mois**, 3 paliers.

### Pricing par tier

| Tier        | Par agent/mois | Agents inclus      | Playbooks | SSO + Audit  | Marketplace          |
| ----------- | -------------- | ------------------ | --------- | ------------ | -------------------- |
| **Starter** | 29 $           | 1                  | 4         | ✗            | Catalogue            |
| **Pro**     | 79 $           | 3 (pas d'overages) | 20+       | API audit    | Curé + upload custom |
| **Team**    | Custom         | Illimité           | 50+       | ✓ SSO + SIEM | Marketplace full     |

### Logique des coûts

**Coût marginal réel côté client = son abonnement Claude.** Trois ordres de grandeur, avec
leur statut de preuve — un chiffre sans relevé archivé n'est pas présenté comme mesuré :

- **Conversation simple** : ~0,06 $/tour — [MESURÉ, phase 1 e2e réel](build/state.json)
  (`phase_1_summary.real_e2e`)
- **PR autonome (analyse → code → push → tests verts)** : ~0,42 $ par exécution —
  [OBSERVÉ EN SESSION, non archivé] : le chiffre vient d'une exécution phase 3 reprise dans le
  [README](../README.md) ; aucun relevé de coût n'a été conservé, la valeur 0,42 présente dans
  `phase3-e2e.test.ts` n'est qu'une donnée de test.
- **Démo 3 agents (demande → analyse → tâche assignée → PR → rapport coût)** : 0,51 $ —
  [MESURÉ, phase 5](plans/phase-5.md)

**Nos coûts d'infra hébergée** (plan de contrôle multi-serveurs) — [HYPOTHÈSE], rien n'est
hébergé à ce jour :

- Dashboard multi-tenant, API audit, orchestration : ~50–100 $ par cluster (N agents sur M VPS)
- Facturation à la granularité `agents actifs/mois` absorbe cette base

### Ajustements futurs

- Overages au-delà de N agents → palier suivant
- Comptes Claude consolidés → réduction si client apporte son account Anthropic d'équipe
- Volume > 50 agents → custom pricing

## Risques — à adresser honnêtement

### Dépendance aux comportements non documentés du CLI Claude

**Problème** : le CLI `claude` expose un contrat REPL, mais les hooks de plugins, résolution des skills, chargement des settings verrouillés ne sont pas formellement spécifiés. Phases 0–5 ont découvert empiriquement :

- Settings verrouillés appliqués APRÈS chargement des skills
- Hooks injectés hors du moteur de permissions, jamais refusables
- `--output-format stream-json` buffering interruptible par timeout réseau

**Réponse** : harnais de conformité (tests contre vraies sessions Claude, plafonds non négociables) en phase 6. Acceptons le risque, documentons les limites.

### CGU abonnement Claude pour usage multi-agents

**Problème** : un compte Claude individuel lancé par N agents différents simultanément peut violer les CGU Anthropic (détection de partage ou d'automations). Actuellement : un seul agent actif à la fois, contournant la limite.

**Réponse** : comptes Claude d'équipe (sous fédération SSO) sont la sortie officiellement supportée (offre payante). Phase 6 documente la limitation, phase 7 offre le levier business (vendre le cluster SSO comme forfait).

### Concurrence des offres agents managées (OpenAI, Vercel, Google)

**Problème** : grandes plateformes offrent des agents managés sans infra propre (mais avec verrouillage à leurs données). AZIZ impose un VPS (coût opérationnel) en contrepartie de la souveraineté. Les deux jouent sur des terrains différents.

**Réponse** : ICP = souveraineté + GitHub/Slack + petites équipes (2–30). Marketing axé sur gouvernance (audit immuable, secrets non migrés, pas de SaaS). Pas de pivot stratégique : AZIZ défend le cas d'usage « entreprise privée, données sensibles », pas le cas de masse.

## Mesures d'activation — implémentation

- **Télémétrie d'opt-in** : dashboard récapitule les étapes (agent créé, premier chat, première tâche, première PR, coût mesuré) sans envoi serveur
- **CLI doctor** : rapporte quels outils/comptes manquent pour chaque étape (« tu es bloqué sur la première tâche car ton agent n'a pas de jeton GitHub »)
- **Journal coûts** : `aziz cost --by day` vérifié contre ledger, aucun écart = fond de garantie moral

---

## Annexe — ce que le dépôt permet (et ne permet pas) de chiffrer

`docs/build/state.json` enregistre l'avancement des phases, les décisions et quelques
exécutions e2e réelles. Il n'enregistre **ni heures de travail, ni coût par phase** : aucun
calendrier chiffré n'est donc publié ici. Les seuls coûts vérifiables du dépôt sont ceux cités
plus haut (0,06 $/tour, 0,51 $ pour la démo phase 5) et la dépense d'intégration de la phase 1,
`~1,5 $ au total` ([`build/state.json`](build/state.json), `phase_1_summary.spend_usd_subscription`).

Toute estimation de charge pour les phases 6–7 relève de l'[HYPOTHÈSE] et n'est pas chiffrée
tant qu'elle n'est pas mesurée.

---

AZIZ est construite en modèle open core : le moteur est exposé (testable, auditable,
contributif), la valeur commerciale monte sur des briques propriétaires (orchestration
multi-tenant, marketplace curée, fédération).
