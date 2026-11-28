import { brandify, Wordmark } from './components/Logo';
import { useStore } from './store';
import { Sidebar } from './components/Sidebar';
import { Home } from './components/Home';
import { Workspace } from './components/Workspace';
import { Settings } from './components/Settings';
import { Knowledge } from './components/Knowledge';

export function App() {
  const page = useStore((s) => s.page);
  const connected = useStore((s) => s.connected);
  const connErr = useStore((s) => s.connectionError);
  const toast = useStore((s) => s.toast);
  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        {!connected ? (
          <div className="conn">{connErr ? brandify(connErr) : <>Connecting to the <Wordmark /> runtime…</>}</div>
        ) : page === 'settings' ? (
          <Settings />
        ) : page === 'knowledge' ? (
          <Knowledge />
        ) : page === 'task' ? (
          <Workspace />
        ) : (
          <Home />
        )}
      </main>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
