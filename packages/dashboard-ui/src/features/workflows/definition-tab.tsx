/**
 * Onglet « Définition » : la définition telle qu'on la lit, pas telle qu'on
 * l'écrit.
 *
 * READ-ONLY BY DESIGN, and that is not a shortcut. A guided FORM that writes
 * YAML back would either lose an operator's comments and layout (the reason
 * their file is still readable in six months) or need a round-trip editor for
 * every construct the schema has — while the YAML tab next door already edits
 * everything, validated live, with the errors pointing at the exact path.
 * So this tab answers « qu'est-ce que ce workflow fait ? » in French, and the
 * neighbouring one answers « comment le changer ? ».
 */
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { usdText } from '@/lib/format';
import type { WorkflowParsed } from '@/api/types';
import { relativeUntil, STEP_TYPE_LABELS, triggerText } from './labels';

function Field({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-3 py-1.5 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-right">{children}</span>
    </div>
  );
}

/** French names for the two policies an operator most often gets wrong. */
const MISSED_LABELS: Record<string, string> = {
  skip: 'ignorer le passage manqué',
  catch_up: 'rattraper une seule fois',
};

const ON_CONCURRENT_LABELS: Record<string, string> = {
  queue: 'mettre en file',
  skip: 'ne pas lancer',
};

export function DefinitionTab({ parsed }: { parsed: WorkflowParsed }): JSX.Element {
  const vars = Object.entries(parsed.vars);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Déclencheurs</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2" data-testid="workflow-triggers">
              {parsed.triggers.map((trigger, index) => (
                <li key={index} className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm">{triggerText(trigger)}</span>
                  {trigger.kind === 'cron' ? (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {trigger.nextRunAt == null ? (
                        'aucun passage prévu'
                      ) : (
                        <span title={new Date(trigger.nextRunAt).toLocaleString()}>
                          {relativeUntil(trigger.nextRunAt)}
                        </span>
                      )}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-muted-foreground">
              Fuseau horaire : {parsed.timezone}. Les heures des déclencheurs cron s’entendent dans
              ce fuseau, jamais en UTC.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Limites</CardTitle>
          </CardHeader>
          <CardContent className="divide-y">
            <Field label="Plafond du run">{usdText(parsed.budgetUsd)}</Field>
            <Field label="Délai maximum">{parsed.timeout === '' ? 'aucun' : parsed.timeout}</Field>
            <Field label="Runs simultanés">{parsed.concurrency}</Field>
            <Field label="Si un run tourne déjà">
              {ON_CONCURRENT_LABELS[parsed.onConcurrent] ?? parsed.onConcurrent}
            </Field>
            <Field label="Si l’heure a été manquée">
              {MISSED_LABELS[parsed.missed] ?? parsed.missed}
            </Field>
          </CardContent>
        </Card>
      </div>

      {vars.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Variables</CardTitle>
          </CardHeader>
          <CardContent className="divide-y">
            {vars.map(([key, value]) => (
              <Field key={key} label={key}>
                <code className="font-mono text-xs">{value}</code>
              </Field>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Étapes</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>#</TableHead>
                  <TableHead>Identifiant</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead>Ce qu’elle fait</TableHead>
                  <TableHead>Attend</TableHead>
                  <TableHead>Condition</TableHead>
                  <TableHead>En cas d’échec</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {/* In TOPOLOGICAL order, not declaration order: this is the
                    sequence the engine will actually run them in, which is
                    what an operator is trying to read. */}
                {parsed.order.map((id, index) => {
                  const step = parsed.steps.find((candidate) => candidate.id === id);
                  if (step === undefined) return null;
                  return (
                    <TableRow key={id} data-testid="workflow-step-row">
                      <TableCell className="text-muted-foreground tabular-nums">
                        {index + 1}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{step.id}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{STEP_TYPE_LABELS[step.type] ?? step.type}</Badge>
                      </TableCell>
                      <TableCell className="text-sm">{step.agent ?? '—'}</TableCell>
                      <TableCell className="max-w-sm break-words text-sm">{step.summary}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {step.needs.length === 0 ? '—' : step.needs.join(', ')}
                      </TableCell>
                      <TableCell className="max-w-[12rem] break-words font-mono text-xs">
                        {step.when ?? '—'}
                      </TableCell>
                      <TableCell className="text-sm">
                        {step.onFailure === 'retry'
                          ? `réessayer (${String(step.retries)}×)`
                          : step.onFailure === 'continue'
                            ? 'continuer'
                            : 'arrêter le run'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
