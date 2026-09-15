/**
 * Le contrat entre le routeur et un module de domaine (ADR-0017).
 *
 * Un module exporte trois choses : son inventaire {@link RouteModule.routes},
 * un prédicat SYNCHRONE {@link RouteModule.matches}, et un
 * {@link RouteModule.handle} qui reçoit le {@link RouteContext}.
 *
 * POURQUOI `matches` EST SYNCHRONE : `await`er une fonction asynchrone pour
 * CHAQUE requête insère un saut de microtâche avant tous les autres
 * gestionnaires, et ce fichier documente (note « found live » sur
 * `auditRefused`) qu'un `GET`/`DELETE` portant un corps plus un gestionnaire
 * lent déclenche la gestion « bad request » de Node sur la socket. C'est
 * arrivé : l'ajout d'un `await` inconditionnel a transformé trois `405` en
 * `400` dans `dashboard-server.test.ts`. Un test de correspondance synchrone
 * ne coûte rien et laisse chaque route au timing qu'elle avait.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { DashboardRole } from '@aziz/core';

import type { AdminActions } from '../admin-actions.js';
import type { AdminAudit } from './audit.js';
import type { ReadStore } from './read-store.js';
import type { DashboardPrincipal } from './auth.js';

/**
 * Une route, telle qu'elle est inventoriée dans `docs/web/routes.md`.
 *
 * `path` porte des paramètres entre chevrons (`<agent>`, `<id>`) ; le test
 * d'inventaire les remplace par un segment concret pour vérifier que
 * {@link RouteModule.matches} accepte le chemin et que
 * `requiredRole` rend bien {@link RouteSpec.role}.
 */
export interface RouteSpec {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  role: DashboardRole;
  /** Nom du gestionnaire, pour que la doc pointe vers du code réel. */
  handler: string;
}

/** Ce que le serveur met à disposition d'un gestionnaire de route. */
export interface RouteContext extends AdminAudit {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly segments: string[];
  /** `req.method ?? 'GET'`, calculé une fois par le routeur. */
  readonly method: string;
  readonly principal: DashboardPrincipal;
  /** `Date.now()` au début du dispatch, partagé par toutes les lectures d'une requête. */
  readonly now: number;
  readonly azizHome: string;
  /**
   * Les lectures `company.sqlite`, exécutées hors de la boucle d'événements
   * (`server/read-store.ts`). Une route ne doit JAMAIS ouvrir la base
   * elle-même : `node:sqlite` est synchrone, et un écrivain qui tient un
   * verrou gèlerait alors le serveur entier, routes sans base comprises.
   */
  readonly reads: ReadStore;
  /**
   * `undefined` quand le dashboard tourne sans actions admin : toutes les
   * routes `/api/admin/*` et `/api/memory` répondent alors 404.
   */
  readonly admin: AdminActions | undefined;
  readonly claudeHudCacheDir: string;
  /**
   * Flux SSE de console ouverts, clés `<principal id>|<agent>`. Le serveur en
   * est propriétaire (`stop()` les ferme tous) ; `routes/console.ts` y ajoute
   * et en retire.
   */
  readonly consoleStreams: Map<string, () => void>;
  /**
   * `POST /api/admin/dashboard/rotate-token` fait adopter le nouveau jeton au
   * serveur en cours d'exécution.
   */
  adoptToken(token: string): void;
}

/** Un domaine de routes. */
export interface RouteModule {
  readonly domain: string;
  readonly routes: readonly RouteSpec[];
  matches(segments: readonly string[], method: string): boolean;
  handle(ctx: RouteContext): Promise<void>;
}
