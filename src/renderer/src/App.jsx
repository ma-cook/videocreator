import React, { useState } from 'react';
import StudioPage from './pages/StudioPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';

/**
 * App shell — top navigation between the Studio workspace and the Settings
 * page. Routing is simple local state; no router dependency is needed for a
 * two-page desktop app.
 */

const NAV_ITEMS = [
  { id: 'studio', label: 'Studio', component: StudioPage },
  { id: 'settings', label: 'Settings', component: SettingsPage }
];

const styles = {
  shell: {
    minHeight: '100vh',
    display: 'flex',
    flexDirection: 'column',
    background: '#12131a',
    color: '#e6e6f0',
    fontFamily: "'Segoe UI', system-ui, -apple-system, sans-serif"
  },
  nav: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    padding: '10px 20px',
    background: '#1a1c26',
    borderBottom: '1px solid #2b2e3d'
  },
  brand: {
    fontSize: '14px',
    fontWeight: 700,
    color: '#e6e6f0',
    marginRight: '18px',
    letterSpacing: '0.02em'
  },
  navButton: {
    background: 'transparent',
    color: '#9a9ab0',
    border: 'none',
    borderRadius: '6px',
    padding: '7px 14px',
    fontSize: '13.5px',
    cursor: 'pointer'
  },
  navButtonActive: {
    background: '#262a3a',
    color: '#e6e6f0',
    fontWeight: 600
  },
  main: {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column'
  }
};

export default function App() {
  const [route, setRoute] = useState('studio');
  const activeItem = NAV_ITEMS.find((item) => item.id === route) || NAV_ITEMS[0];
  const ActivePage = activeItem.component;

  return (
    <div className="app-shell" style={styles.shell}>
      <nav className="app-nav" style={styles.nav} aria-label="Main navigation">
        <span className="app-brand" style={styles.brand}>
          AI Video Studio
        </span>
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`app-nav-button ${route === item.id ? 'app-nav-button-active' : ''}`}
            style={{
              ...styles.navButton,
              ...(route === item.id ? styles.navButtonActive : null)
            }}
            onClick={() => setRoute(item.id)}
            aria-current={route === item.id ? 'page' : undefined}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <main className="app-main" style={styles.main}>
        <ActivePage />
      </main>
    </div>
  );
}
