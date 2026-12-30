import { Sidebar } from './components/Sidebar';
import { Topbar } from './components/Topbar';
import { Modals } from './components/Modals';
import { ItemDetail } from './components/ItemDetail';
import { RunPage } from './components/RunView';
import { AutomationPage } from './pages/AutomationPage';
import { HomePage } from './pages/HomePage';
import { SettingsPage } from './pages/SettingsPage';
import { WorkbenchPage } from './pages/WorkbenchPage';
import { RelayProvider, useRelay, type PageKey } from './store/RelayContext';

const PAGES: Record<PageKey, { name: string; Page: () => JSX.Element | null }> = {
  work: { name: '工作台', Page: WorkbenchPage },
  home: { name: '主页', Page: HomePage },
  schedule: { name: '自动化', Page: AutomationPage },
  settings: { name: '设置', Page: SettingsPage },
};

function RelayShell() {
  const { activePage, openItemId, openRunId, closeRun, sidebarFolded, mobileMenuOpen, setMobileMenuOpen, toast } = useRelay();
  const { name, Page } = PAGES[activePage];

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
          {openRunId ? <RunPage runId={openRunId} onBack={closeRun} back={openItemId ? '返回事项' : name} />
            : openItemId ? <ItemDetail itemId={openItemId} back={name} />
              : <Page />}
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
