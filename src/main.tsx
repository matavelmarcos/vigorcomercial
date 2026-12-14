import { createRoot } from 'react-dom/client';
import './index.css';
import { setBusinessHours } from './lib/messagingRules';

async function start() {
  const root = createRoot(document.getElementById('root')!);
  if (window.location.pathname.startsWith('/maintenance')) {
    const { default: MaintenanceApp } = await import('./components/MaintenanceApp.tsx');
    root.render(<MaintenanceApp />);
    return;
  }
  try {
    const res = await fetch('/api/auth/hours', { cache: 'no-store' });
    if (res.ok) setBusinessHours(await res.json());
  } catch {
    // sem ligação ao servidor: ficam os horários de origem
  }
  const { default: App } = await import('./App.tsx');
  root.render(<App />);
}

void start();
