# RETEX — Semaine 1 d'exploitation locale

Retour d'expérience sur l'exploitation réelle d'AZIZ sur cette machine (phase 7). Source : les journaux d'audit signés HMAC de `$AZIZ_HOME` :

- `~/.aziz/company-audit.ndjson` — événements company (dépense, tâches, goals, projets)
- `~/.aziz/watch-audit.ndjson` — événements du superviseur `aziz watch` (démarrage, arrêt, santé, redémarrage)

## Fenêtre observée

Les deux journaux ont été réinitialisés le 2026-09-07 (`prevHash` à zéro en `seq:1`) : il n'existe pas d'historique signé antérieur à cette date sur cette machine. La fenêtre exploitable au moment de la rédaction couvre donc :

- `company-audit.ndjson` : 2026-09-07 07:14:13Z → 08:53:11Z (379 événements)
- `watch-audit.ndjson` : 2026-09-07 06:40:54Z → 07:22:01Z (18 événements)

Ce RETEX documente ce qui est réellement observable dans ces journaux, pas une semaine complète de calendrier — les phases précédentes (0 à 6, cf. `docs/plans/phase-*.md`) ont tourné sans que le superviseur `watch` ni la comptabilité `company` ne soient actifs sous cette forme.

## Ce qui a marché

- **Journal signé et chaîné.** Chaque entrée référence le hash de la précédente (`prevHash`/`hash`/`hmac`) ; aucune rupture de chaîne détectée sur les 379 + 18 entrées lues.
- **Cycle de vie des tâches tracé de bout en bout.** La création du goal `goal_245897dfa7f2`, du projet `proj_c1764d0be861`, puis de 3 tâches (`task_5873db16139c`, `task_dd8af6e05f05`, `task_b6b3526f9ab1`) et leur passage `backlog → ready` apparaissent dans l'ordre attendu, avec un délai de quelques secondes entre chaque étape (08:52:44Z → 08:53:11Z).
- **Auto-guérison du superviseur.** Sur les 2 alertes `watch.unhealthy` (agents `leo` et `abedaziz-darragi`, journal âgé de ~604s à 06:40:54Z), le superviseur a redémarré les deux agents automatiquement sans intervention manuelle (`watch.restarted` à 06:49:26Z).
- **Comptabilité de dépense en continu.** 371 événements `company.spend.recorded` sur la fenêtre, répartis entre `leo` (194 événements, cumul final 0,3188 $) et `abedaziz-darragi` (177 événements, cumul final 0,1123 $) — la dépense est enregistrée à grain fin, pas en agrégat en fin de session.

## Ce qui a cassé

- **Crash-loop de l'agent `nora`.** Deux échecs consécutifs de redémarrage (`watch.restart.failed`, raison `died-within-60s`) à 07:21:31Z puis 07:22:01Z, avec un backoff qui double correctement (15s puis 30s). Le journal s'arrête juste après le deuxième échec (dernière entrée `seq:18`) : on ne voit pas si `nora` a fini par tenir ou si le backoff a continué à grimper au-delà — le journal `watch-audit.ndjson` n'a pas d'entrée postérieure à 07:22:01Z alors que `company-audit.ndjson` continue jusqu'à 08:53Z. Point à vérifier : soit `nora` n'a jamais été relancé après ce point, soit le superviseur `watch` a été arrêté avant qu'elle ne se stabilise.
- **Redémarrages fréquents du superviseur lui-même.** 4 `watch.started` en moins de 45 minutes (06:49, 06:59, 07:06, 07:20) avec des `watch.stopped` explicites entre chaque (`reason: stopped.marker`) : le superviseur a été coupé et relancé manuellement à plusieurs reprises pendant la fenêtre, ce qui explique en partie l'alerte `watch.unhealthy` initiale (604s d'inactivité du journal juste avant le premier démarrage).
- **Pas de log applicatif pour diagnostiquer le crash de `nora`.** `watch-audit.ndjson` donne le _symptôme_ (mort avant 60s, deux fois) mais aucune entrée n'indique la cause — il faudrait croiser avec `~/.aziz/agents/nora/state/host.log`, qui n'est pas accessible depuis ce poste.

## Chiffres clés

| Métrique                                       | Valeur                                   |
| ---------------------------------------------- | ---------------------------------------- |
| Événements `company.spend.recorded`            | 371                                      |
| Dépense cumulée `leo`                          | 0,3188 $                                 |
| Dépense cumulée `abedaziz-darragi`             | 0,1123 $                                 |
| Tâches créées / passées en `ready`             | 3 / 3                                    |
| Alertes `watch.unhealthy`                      | 2                                        |
| Redémarrages réussis (`watch.restarted`)       | 7 (leo ×3, abedaziz-darragi ×2, nora ×2) |
| Échecs de redémarrage (`watch.restart.failed`) | 2 (nora, `died-within-60s`)              |

## Enseignements pour la suite

1. **`nora` a besoin d'un diagnostic dédié** avant la prochaine fenêtre d'exploitation : croiser `watch-audit.ndjson` avec son `host.log` pour identifier la cause du crash-loop plutôt que de compter sur le backoff.
2. **Le superviseur `watch` doit rester allumé en continu** pendant la fenêtre d'exploitation — les redémarrages manuels observés cassent la continuité du journal de santé et rendent les alertes `watch.unhealthy` moins fiables comme signal.
3. **Une vraie semaine d'exploitation suppose de ne pas purger `$AZIZ_HOME`** entre les sessions : la réinitialisation du journal à `seq:1` le 2026-09-07 a effacé tout signal antérieur. Le prochain RETEX ne pourra couvrir 7 jours que si les journaux survivent sans purge sur toute la période.

## Reproduire ces chiffres

```bash
# Fenêtre temporelle et compte d'événements par type
python3 - <<'EOF'
import json, collections
c = collections.Counter()
with open("$HOME/.aziz/company-audit.ndjson") as f:
    for line in f:
        c[json.loads(line)["type"]] += 1
print(c)
EOF
```
