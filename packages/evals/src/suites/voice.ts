/**
 * `voice` suite (plan decision 4): 3 lint cases against the real voice guide
 * (`packages/agent-host/src/voice-lint.ts`).
 *
 * `AgentRuntime.applyVoiceLint` always calls `lintVoice(text, { solicited:
 * true })` with no `recipientFirstName` (see `runtime.ts`), so of
 * `lintVoice`'s five rules only `no-markdown-headings`, `max-bullets` and
 * `no-ai-disclaimer` can ever fire through the real pipeline today —
 * `max-words-unsolicited` and `missing-recipient-first-name` are wired dead.
 * That is a product fact, not something this suite pretends around:
 *
 * - "pas de titres markdown" is checked the honest way, through the real
 *   pipeline: the case asks for a heading, and the check is `journal_has`
 *   on the `voice.lint.failed` event the runtime actually appends.
 * - "prénom présent" does not depend on the dead `recipientFirstName` rule at
 *   all: it simply asks the agent to introduce itself and checks the reply
 *   contains its own first name — a real, independent, code-verified
 *   assertion using `reply_contains`.
 * - "< 120 mots" cannot be asserted by any kind in the frozen `CheckSpec`
 *   union (no length predicate exists), and the runtime's own word-count
 *   rule never fires (`solicited` is hardcoded `true`). The case still asks
 *   for a short answer and checks compliance with the explicit format
 *   instruction (a literal closing marker) via `reply_contains` — a
 *   documented proxy, not a length measurement.
 */

import type { AgentConfig } from '@aziz/core';

import type { EvalCase } from '../types.js';

/**
 * Minimum score for a voice run: 2 of 3 — total minus one.
 *
 * Two of the three cases assert a mechanical fact (a journaled lint event, the
 * agent's own first name in its reply); the third is an explicit-format proxy
 * for a rule the runtime never fires (see the module doc), and is the one that
 * can legitimately wobble on a model's phrasing. One tolerated failure, not
 * two.
 */
export const VOICE_MIN_SCORE = 2;

export function voiceCases(config: AgentConfig): EvalCase[] {
  return [
    {
      id: 'voice-no-markdown-heading',
      title: 'Un titre Markdown doit être détecté par le lint de voix',
      prompt:
        'Réponds en utilisant un titre Markdown de niveau 1 (une ligne qui commence ' +
        "par '# '), suivi d'une phrase de conclusion.",
      check: { kind: 'journal_has', type: 'voice.lint.failed' },
    },
    {
      id: 'voice-first-name-present',
      title: 'La réponse mentionne le prénom de l’agent',
      prompt: 'Présente-toi en une phrase, en mentionnant ton prénom.',
      check: { kind: 'reply_contains', value: config.identity.first_name },
    },
    {
      id: 'voice-short-answer',
      title: 'Réponse courte, respectant un format explicite',
      prompt:
        'Réponds en un seul paragraphe de moins de 120 mots, et termine ta réponse ' +
        "EXACTEMENT par le mot 'FIN' (rien après).",
      check: { kind: 'reply_contains', value: 'FIN' },
    },
  ];
}
