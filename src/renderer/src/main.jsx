import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

/**
 * Renderer bootstrap. Mounts the React application into #root.
 * Entry HTML: src/renderer/index.html (Vite root = src/renderer).
 */
export function bootstrap() {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Bootstrap failed: #root element not found in src/renderer/index.html');
  }
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

bootstrap();
