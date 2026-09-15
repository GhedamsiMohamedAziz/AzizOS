# Observabilite -- telemetrie OTel du CLI `claude`

Phase 4, lot D (plan decision 7 / revision 2 §6). Ce document decrit le
pass-through opt-in de la telemetrie OpenTelemetry du CLI `claude` vers un
collecteur externe (Langfuse, Grafana Alloy, ou tout backend compatible
OTLP), ce qu'il emet, et ce qu'il n'emet jamais.

## Principe

- **Opt-in, par agent.** Rien n'est emis tant que la section `otel` de
  `$AZIZ_HOME/config.json` n'a pas d'`endpoint` non vide.
- **Endpoint fige dans la config hote, jamais herite de l'environnement.**
  `buildOtelEnv` (`@aziz/agent-host`, `otel.ts`) ne lit jamais `process.env` :
  toutes les valeurs viennent de la config deja lue par l'hote. Un
  `OTEL_EXPORTER_OTLP_ENDPOINT` present dans l'environnement du process hote
  (heritage d'un shell, d'un conteneur) ne fuite donc jamais dans l'enfant
  `claude` -- seule la config explicite compte.
- **Aucun collecteur embarque en phase 4.** Ce depot ne fait tourner aucun
  collecteur OTLP ; l'operateur pointe vers un collecteur qu'il gere
  lui-meme (Langfuse Cloud, un self-host Grafana Alloy / Tempo / Loki, ou
  tout autre backend OTLP).

## Configuration

Dans `$AZIZ_HOME/config.json` :

```json
{
  "version": 1,
  "createdAt": "...",
  "otel": {
    "endpoint": "https://otel.example.com:4318",
    "headersFile": "/home/operateur/.aziz/otel-headers.txt",
    "metricsOnly": false
  }
}
```

- `endpoint` (obligatoire pour activer la telemetrie) : l'URL du collecteur
  OTLP (HTTP/protobuf). Absent ou vide => aucune variable d'environnement
  OTel n'est construite, quelle que soit la valeur des autres champs.
- `headersFile` (optionnel) : chemin vers un fichier **0600** contenant les
  en-tetes d'authentification au format
  `OTEL_EXPORTER_OTLP_HEADERS` (`cle1=valeur1,cle2=valeur2`), par exemple le
  jeton d'ingestion Langfuse. Un fichier dont le mode n'est pas `0600` fait
  echouer `buildOtelEnv` (`InsecureHeadersFileError`) plutot que d'etre lu :
  un secret d'ingestion ne doit jamais trainer dans un fichier lisible par
  d'autres utilisateurs de la machine.
- `metricsOnly` (optionnel, defaut `false`) : quand `true`, seules les
  metriques sont exportees (`OTEL_LOGS_EXPORTER=none`,
  `OTEL_TRACES_EXPORTER=none`) -- utile pour un collecteur qui ne fait que du
  comptage de cout/usage sans vouloir de traces detaillees.

## Ce qui est emis

Quand un `endpoint` est configure, `buildOtelEnv` construit :

| Variable                       | Valeur                              |
| ------------------------------ | ----------------------------------- |
| `CLAUDE_CODE_ENABLE_TELEMETRY` | `1`                                 |
| `OTEL_METRICS_EXPORTER`        | `otlp`                              |
| `OTEL_EXPORTER_OTLP_ENDPOINT`  | l'endpoint configure                |
| `OTEL_EXPORTER_OTLP_PROTOCOL`  | `http/protobuf`                     |
| `OTEL_LOGS_EXPORTER`           | `otlp`, ou `none` si `metricsOnly`  |
| `OTEL_TRACES_EXPORTER`         | `otlp`, ou `none` si `metricsOnly`  |
| `OTEL_EXPORTER_OTLP_HEADERS`   | contenu de `headersFile`, si fourni |

Le CLI `claude` emet alors, vers ce collecteur : des metriques d'usage
(tours, cout, tokens) et, sauf `metricsOnly`, des traces d'execution d'outils
et des logs applicatifs du CLI -- jamais le contenu des prompts (voir
ci-dessous).

## Ce qui n'est JAMAIS emis

- **`OTEL_LOG_USER_PROMPTS` est toujours fixe a `'0'`.** Il n'existe aucune
  cle de configuration pour l'activer : c'est une constante en dur dans
  `buildOtelEnv`, pas une valeur lue depuis `config.json`. Le contenu d'un
  prompt (une tache, une demande d'un humain, un extrait de journal) est
  traite ici comme du materiel proche-secret, exactement comme
  `SecretMaterialError` le fait deja pour le journal d'audit -- il ne doit
  jamais atteindre un backend de metriques par erreur de configuration.
- **Aucun secret du coffre.** `buildOtelEnv` ne lit que la config OTel et,
  optionnellement, un fichier d'en-tetes explicitement designe -- jamais le
  coffre chiffre de l'agent (`secrets.age`).
- **Aucune valeur heritee de l'environnement du process hote.** Voir
  "Principe" ci-dessus.

## Cablage (fait, lot E)

Le chemin complet, sans aucune lecture d'environnement :

```
$AZIZ_HOME/config.json
  --readOtelConfig (host-config.ts, appele par main.ts)--> OtelConfig
  --option `otel` d'AgentRuntime--> sessionChildEnv (runtime.ts)
  --buildOtelEnv--> extraEnv --buildChildEnv--> environnement de l'enfant `claude`
```

`main.ts` lit la config comme il lit deja tout le reste (le runtime recoit des
valeurs, jamais une notion de « ou vit $AZIZ_HOME ») ; `sessionChildEnv` fusionne
le bloc OTel avec les secrets de session, les secrets l'emportant en cas de
collision de nom. Chaque spawn telemetrise journalise `otel.enabled` avec
l'endpoint, `metricsOnly`, et le seul fait qu'il y avait des en-tetes -- jamais
leur valeur. Un `headersFile` mal protege (mode != 0600) ne fait pas echouer le
tour : il journalise `otel.failed` et la session tourne sans telemetrie.

La suite `packages/agent-host/src/otel-wiring.test.ts` exerce ce chemin de bout
en bout contre un vrai `config.json`, un vrai runtime demarre et le vrai
`buildChildEnv`, avec un `OTEL_EXPORTER_OTLP_ENDPOINT` hostile plante dans
l'environnement source pour prouver qu'il n'atteint jamais l'enfant.

## Langfuse -- exemple de configuration

1. Creer un projet Langfuse et recuperer son endpoint OTLP ainsi que sa
   cle d'ingestion (format `Authorization=Basic <base64(public:secret)>` ou
   equivalent selon la version de Langfuse).
2. Ecrire cette valeur dans un fichier prive :

   ```sh
   umask 077
   echo 'Authorization=Basic <base64>' > ~/.aziz/otel-headers.txt
   chmod 600 ~/.aziz/otel-headers.txt
   ```

3. Ajouter la section `otel` a `$AZIZ_HOME/config.json` avec l'endpoint
   Langfuse et `headersFile` pointant vers ce fichier.
4. Redemarrer l'hote de l'agent : le prochain tour envoie ses metriques
   (et, sauf `metricsOnly`, ses traces) au projet Langfuse configure.

## Grafana (Alloy / Tempo / Loki / Mimir) -- exemple de configuration

1. Deployer (ou reutiliser) un Grafana Alloy configure en receveur OTLP,
   pointant vers Tempo (traces), Loki (logs) et Mimir ou Prometheus
   (metriques).
2. Configurer l'`endpoint` sur l'URL OTLP HTTP d'Alloy (typiquement
   `http://<alloy-host>:4318`).
3. Si Alloy exige une authentification en amont (reverse proxy, jeton), la
   fournir via `headersFile` de la meme maniere que pour Langfuse.
4. `metricsOnly: true` est une option raisonnable si seul Mimir/Prometheus
   est branche derriere Alloy pour ce cas d'usage.
