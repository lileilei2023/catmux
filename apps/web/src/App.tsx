import { DEFAULT_DAILY_BUDGET_USD } from '@relay/shared';
import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { Modals } from './components/Modals';
import { WorkbenchPage } from './pages/WorkbenchPage';
import { InboxPage } from './pages/InboxPage';
import { InsightsPage } from './pages/InsightsPage';
import { RunnersPage } from './pages/RunnersPage';
import { PoolPage } from './pages/PoolPage';
import { AutomationPage } from './pages/AutomationPage';
import { RelayProvider, useRelay } from './store/RelayContext';

function RelayShell() {
  const {
    activePage,
    activeProject,
    projects,
    health,
    insights,
    useMock,
    sidebarFolded,
    mobileMenuOpen,
    setMobileMenuOpen,
    setBudgetModalOpen,
    updateProjectInStore,
    selectSession,
    showToast,
    toast,
  } = useRelay();

  const dailyBudgetUsd =
    insights?.dailyBudgetUsd ??
    activeProject?.config.dailyBudgetUsd ??
    DEFAULT_DAILY_BUDGET_USD;
  const dailySpentUsd = insights?.estimatedCostUsd ?? 0;

  return (
    <>
      <div
        id="app"
        className={`${sidebarFolded ? 'fold' : ''} ${mobileMenuOpen ? 'showmenu' : ''}`.trim()}
      >
        <Sidebar />
        <main
          onClick={() => {
            if (mobileMenuOpen) setMobileMenuOpen(false);
          }}
        >
          <Topbar />
          {activePage === 'work' && <WorkbenchPage />}
          {activePage === 'inbox' && <InboxPage />}
          {activePage === 'insight' && <InsightsPage />}
          {activePage === 'runners' && <RunnersPage />}
          {activePage === 'pool' && (
            <PoolPage
              project={activeProject}
              projects={projects}
              useMock={useMock}
              onProjectUpdated={updateProjectInStore}
              onOpenSession={(sid) => selectSession(sid, true)}
              onNotify={showToast}
            />
          )}
          {activePage === 'schedule' && (
            <AutomationPage
              project={activeProject}
              runners={health?.runners ?? []}
              dailyBudgetUsd={dailyBudgetUsd}
              dailySpentUsd={dailySpentUsd}
              useMock={useMock}
              onOpenBudgetModal={() => setBudgetModalOpen(true)}
              onNotify={showToast}
            />
          )}
        </main>
      </div>

      <Modals />

      <div id="toast" role="status" className={toast ? 'on' : ''}>
        {toast ?? ''}
      </div>
    </>
  );
}

export function App() {
  return (
    <RelayProvider>
      <RelayShell />
    </RelayProvider>
  );
}
