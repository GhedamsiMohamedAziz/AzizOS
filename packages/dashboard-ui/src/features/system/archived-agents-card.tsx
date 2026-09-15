/**
 * Agents archivés — an archived agent is never destroyed, only moved under
 * `archived/`, and can be brought back at any time.
 *
 * RESTORE SENDS THE DIRECTORY'S BASENAME, NOT ITS PATH. `POST
 * /api/admin/agents/restore` refuses any `dir` containing a separator (it
 * resolves the name inside `archived/` itself, which is what keeps the route
 * from being a path-traversal door). The entry's `path` is absolute, so it
 * has to be reduced to its last segment before it is sent — a regression that
 * was found live on the legacy dashboard, and the reason this comment exists.
 */
import { RotateCcw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { QueryState } from '@/components/states';
import { useRestoreAgent } from '@/api/mutations';
import { useArchivedAgents } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import { useCanMutate } from '@/features/shell/session';

/** Last path segment of an absolute archive path, tolerating either separator. */
export function archiveDirName(path: string): string {
  const segments = path.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? path;
}

export function ArchivedAgentsCard(): JSX.Element {
  const query = useArchivedAgents(true);
  const restore = useRestoreAgent();
  const canMutate = useCanMutate();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Agents archivés</CardTitle>
        <CardDescription>
          Déplacés sous <code className="font-mono">archived/</code>, restaurables à tout moment.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les agents archivés"
          emptyMessage="Aucun agent archivé."
          isEmpty={(entries) => entries.length === 0}
        >
          {(entries) => (
            <ul className="space-y-2">
              {entries.map((entry) => (
                <li
                  key={entry.path}
                  className="flex flex-wrap items-center gap-3 rounded-md border p-2.5"
                >
                  <span className="font-medium">{entry.name}</span>
                  <span className="text-xs text-muted-foreground" title={entry.archivedAt}>
                    archivé {relativeAgo(entry.archivedAt)}
                  </span>
                  {canMutate ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ml-auto"
                      disabled={restore.isPending}
                      onClick={() => {
                        restore.mutate(archiveDirName(entry.path));
                      }}
                    >
                      <RotateCcw className="mr-1 h-4 w-4" aria-hidden="true" />
                      Restaurer
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
