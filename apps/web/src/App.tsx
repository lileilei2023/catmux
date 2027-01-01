import { Sidebar } from './components/Sidebar';
import { Splitter, restoreWidths } from './components/Splitter';
import { Topbar } from './components/Topbar';
import { Launcher } from './components/Launcher';
import { PlaceWatch } from './components/PlacePanel';
import { Modals } from './components/Modals';
import { ItemDetail } from './components/ItemDetail';
import { TrainDetail } from './components/TrainDetail';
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

restoreWidths();

const BACK = { item: '返回事项', train: '返回班车' };

function RelayShell() {
  const { activePage, openItemId, openTrainId, detailBehind, openRunId, closeRun, sidebarFolded, mobileMenuOpen, setMobileMenuOpen, toast } = useRelay();
  const { name, Page } = PAGES[activePage];
  const back = detailBehind ? BACK[detailBehind] : name;

  return (
    <>
      <div
        id="app"
        className={`${sidebarFolded ? 'fold' : ''} ${mobileMenuOpen ? 'showmenu' : ''}`.trim()}
      >
        <Sidebar />
        {!sidebarFolded && <Splitter side="left" />}
        <main
          onClick={() => {
            if (mobileMenuOpen) setMobileMenuOpen(false);
          }}
        >
          <Topbar />
          <PlaceWatch />
          {openRunId ? <RunPage runId={openRunId} onBack={closeRun} back={openItemId ? BACK.item : openTrainId ? BACK.train : name} />
            : openItemId ? <ItemDetail itemId={openItemId} back={back} />
              : openTrainId ? <TrainDetail trainId={openTrainId} back={back} />
              : <Page />}
        </main>
      </div>

      <Launcher />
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
