/** Système — santé, services, alertes, agents archivés, sauvegardes, version, utilisateurs, thème et accès. */
import { AlertsCard } from '@/features/system/alerts-card';
import { ArchivedAgentsCard } from '@/features/system/archived-agents-card';
import { ThemeCard, TokenCard } from '@/features/system/access-cards';
import { AuditCard } from '@/features/system/audit-card';
import { BackupsCard } from '@/features/system/backups-card';
import { HealthCard } from '@/features/system/health-card';
import { ServicesCard } from '@/features/system/services-card';
import { UsersCard } from '@/features/system/users-card';
import { VersionCard } from '@/features/system/version-card';

export function SystemPage(): JSX.Element {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <HealthCard />
      <ServicesCard />
      <AlertsCard />
      <ArchivedAgentsCard />
      <VersionCard />
      <ThemeCard />
      {/* Admin-only, and it renders nothing for anybody else. */}
      <TokenCard />
      <div className="xl:col-span-2">
        {/* ADR-0011 : lecture + un seul bouton mutant. Ni restauration ni
            mise a jour depuis l'interface -- la carte le dit et renvoie au
            RUNBOOK. */}
        <BackupsCard />
      </div>
      <div className="xl:col-span-2">
        <UsersCard />
      </div>
      <div className="xl:col-span-2">
        <AuditCard />
      </div>
    </div>
  );
}
