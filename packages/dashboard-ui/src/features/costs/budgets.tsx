/**
 * Budgets — DÉCLARÉ versus APPLIQUÉ, side by side, and now editable.
 *
 * The distinction is the whole point and is easy to get wrong: `agent.yaml`'s
 * `limits.budget_usd` block is INFORMATIVE (a statement of intent), while the
 * ledger's `budgets` table is what the agent-host actually ENFORCES — a turn
 * is refused when the enforced day or month window is exhausted. An agent can
 * therefore declare a 5 $ cap and be entirely unconstrained at runtime, which
 * is exactly what the « non contraint » badge says.
 *
 * EVERY WRITE HERE GOES THROUGH `aziz budget set|sync|unset`'s own functions
 * (`AdminActions` → `packages/cli/src/commands/budget.ts`). There is
 * deliberately no second path into that table from the browser: a dashboard
 * that wrote its own row would be free to disagree with the CLI about what a
 * cap means, and an operator would have no way to tell which one the host
 * obeys.
 *
 * The « Appliquer » button appears only when the two columns actually differ,
 * because that is the only moment it does something an operator can predict:
 * copy the declared numbers over the enforced ones, in one click, without
 * retyping them.
 */
import { useEffect, useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { useSetBudget, useSyncBudget, useUnsetBudget } from '@/api/mutations';
import { usdText } from '@/lib/format';
import type { BudgetsApiResponse } from '@/api/types';
import { Mutating } from '@/features/shell/session';

type BudgetAgent = BudgetsApiResponse['agents'][number];

function BudgetLine({
  label,
  spent,
  cap,
}: {
  label: string;
  spent: number;
  cap: number | null;
}): JSX.Element {
  if (cap === null) {
    return (
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">
          {label} : {usdText(spent)} — sans plafond
        </p>
      </div>
    );
  }
  // A cap of exactly 0 means "nothing is allowed", so any spend is 100 %.
  const ratio = cap === 0 ? 1 : spent / cap;
  const percent = Math.min(100, Math.round(ratio * 100));
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums">
          {spent.toFixed(2)} / {cap.toFixed(2)} $
        </span>
      </div>
      <Progress
        value={percent}
        aria-label={`${label} : ${String(percent)} % du plafond`}
        className={ratio >= 1 ? '[&>div]:bg-destructive' : ratio >= 0.8 ? '[&>div]:bg-warn' : ''}
      />
    </div>
  );
}

/** A money field. Kept as a STRING while editing so "1." and "" are typable. */
function AmountField({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}): JSX.Element {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Input
        id={id}
        inputMode="decimal"
        value={value}
        disabled={disabled}
        className="h-8 tabular-nums"
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    </div>
  );
}

/** `"3.50"` → `3.5`, or `null` when the text is not a usable positive amount. */
function parseAmount(raw: string): number | null {
  const value = Number(raw.replace(',', '.'));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Two amounts differ only if they differ by more than a hundredth of a cent. */
function differs(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a !== b;
  return Math.abs(a - b) > 1e-4;
}

function BudgetCard({ agent }: { agent: BudgetAgent }): JSX.Element {
  const enforced = agent.enforced;
  const setBudget = useSetBudget();
  const syncBudget = useSyncBudget();
  const unsetBudget = useUnsetBudget();

  const [editing, setEditing] = useState(false);
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [task, setTask] = useState('');
  const [confirmUnset, setConfirmUnset] = useState(false);

  // Seed the form from whatever is ENFORCED, falling back to what is
  // DECLARED: opening the editor on an unconstrained agent should offer the
  // numbers its config already states, not three empty boxes. A server that
  // predates `taskCapUsd` sends neither, and the field opens empty — which
  // the "three caps required" guard below already handles.
  useEffect(() => {
    if (!editing) return;
    const seed = (a: number | null | undefined, b: number | null | undefined): string =>
      a !== null && a !== undefined ? String(a) : b !== null && b !== undefined ? String(b) : '';
    setDay(seed(enforced.dayCapUsd, agent.dayCapUsd));
    setMonth(seed(enforced.monthCapUsd, agent.monthCapUsd));
    setTask(seed(enforced.taskCapUsd, agent.taskCapUsd));
  }, [editing, agent.agent]);

  const dayExhausted =
    enforced.hasRow && enforced.dayRemainingUsd !== null && enforced.dayRemainingUsd <= 0;
  const monthExhausted =
    enforced.hasRow && enforced.monthRemainingUsd !== null && enforced.monthRemainingUsd <= 0;

  // « Appliquer » only makes sense when the declared and enforced numbers
  // actually disagree — including the case where nothing is enforced at all.
  const diverges =
    agent.hasCap &&
    (!enforced.hasRow ||
      differs(agent.dayCapUsd, enforced.dayCapUsd) ||
      differs(agent.monthCapUsd, enforced.monthCapUsd));

  const pending = setBudget.isPending || syncBudget.isPending || unsetBudget.isPending;
  const parsed = {
    day: parseAmount(day),
    month: parseAmount(month),
    task: parseAmount(task),
  };
  const formValid = parsed.day !== null && parsed.month !== null && parsed.task !== null;

  return (
    <Card data-testid="budget-card" data-agent={agent.agent}>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
        <CardTitle className="text-sm">{agent.agent}</CardTitle>
        {dayExhausted || monthExhausted ? (
          <Badge variant="destructive">plafond atteint</Badge>
        ) : !enforced.hasRow ? (
          <Badge variant="outline">non contraint</Badge>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Plafond déclaré
          </p>
          <BudgetLine
            label="jour"
            spent={agent.daySpentUsd}
            cap={agent.hasCap ? agent.dayCapUsd : null}
          />
          <BudgetLine
            label="mois"
            spent={agent.monthSpentUsd}
            cap={agent.hasCap ? agent.monthCapUsd : null}
          />
        </div>
        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Plafond appliqué
          </p>
          {enforced.hasRow ? (
            <>
              <BudgetLine label="jour" spent={agent.daySpentUsd} cap={enforced.dayCapUsd} />
              <BudgetLine label="mois" spent={agent.monthSpentUsd} cap={enforced.monthCapUsd} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Aucune ligne dans la table : rien n’est refusé à l’exécution.
            </p>
          )}
        </div>

        {diverges ? (
          <div className="rounded-md border border-warn/40 bg-warn/10 p-2 text-sm">
            <p className="text-muted-foreground">
              Le déclaré et l’appliqué divergent : ce que l’agent annonce n’est pas ce qui le
              contraint.
            </p>
            <Mutating>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-2"
                data-testid="budget-apply"
                disabled={pending}
                onClick={() => {
                  syncBudget.mutate({ agent: agent.agent });
                }}
              >
                Appliquer le déclaré
              </Button>
            </Mutating>
          </div>
        ) : null}

        {editing ? (
          <div className="space-y-3 rounded-md border p-3">
            <div className="grid grid-cols-3 gap-2">
              <AmountField
                id={`budget-${agent.agent}-day`}
                label="jour ($)"
                value={day}
                onChange={setDay}
                disabled={pending}
              />
              <AmountField
                id={`budget-${agent.agent}-month`}
                label="mois ($)"
                value={month}
                onChange={setMonth}
                disabled={pending}
              />
              <AmountField
                id={`budget-${agent.agent}-task`}
                label="tâche ($)"
                value={task}
                onChange={setTask}
                disabled={pending}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Les trois plafonds sont obligatoires et strictement positifs : un plafond nul n’est
              pas « pas de limite », c’est « aucun tour ne peut démarrer ».
            </p>
            <div className="flex flex-wrap gap-2">
              <Mutating>
                <Button
                  type="button"
                  size="sm"
                  data-testid="budget-save"
                  disabled={pending || !formValid}
                  onClick={() => {
                    if (parsed.day === null || parsed.month === null || parsed.task === null)
                      return;
                    setBudget.mutate(
                      {
                        agent: agent.agent,
                        perDayUsd: parsed.day,
                        perMonthUsd: parsed.month,
                        perTaskUsd: parsed.task,
                      },
                      { onSuccess: () => setEditing(false) },
                    );
                  }}
                >
                  Enregistrer
                </Button>
              </Mutating>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => setEditing(false)}
              >
                Annuler
              </Button>
              {enforced.hasRow ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-destructive"
                  data-testid="budget-unset"
                  disabled={pending}
                  onClick={() => setConfirmUnset(true)}
                >
                  Retirer le plafond
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="budget-edit"
            disabled={pending}
            onClick={() => setEditing(true)}
          >
            Modifier les plafonds
          </Button>
        )}
      </CardContent>

      <AlertDialog
        open={confirmUnset}
        onOpenChange={(open) => {
          if (!open) setConfirmUnset(false);
        }}
      >
        <AlertDialogContent data-testid="budget-unset-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Retirer le plafond de {agent.agent} ?</AlertDialogTitle>
            <AlertDialogDescription>
              Plus rien ne bornera sa dépense à l’exécution : ni le jour, ni le mois, ni la tâche.
              Le plafond déclaré dans <code className="font-mono">agent.yaml</code> restera purement
              informatif.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="budget-unset-confirm"
              onClick={() => {
                unsetBudget.mutate({ agent: agent.agent }, { onSuccess: () => setEditing(false) });
                setConfirmUnset(false);
              }}
            >
              Retirer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

export function Budgets({ agents }: { agents: BudgetAgent[] }): JSX.Element {
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {agents.map((agent) => (
        <BudgetCard key={agent.agent} agent={agent} />
      ))}
    </div>
  );
}
