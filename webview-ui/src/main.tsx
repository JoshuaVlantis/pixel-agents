import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App.tsx';
import { isBrowserRuntime } from './runtime';

async function main() {
  if (isBrowserRuntime) {
    const { initBrowserMock } = await import('./browserMock.js');
    await initBrowserMock();
    // Open the WebSocket to the standalone host (if one is running). When the
    // server greets us with layoutLoaded / settingsLoaded, those replace the
    // mock-dispatched defaults. If no server is running, we stay in mock mode.
    const { connectWebSocket } = await import('./wsTransport.js');
    void connectWebSocket().catch((e: unknown) => {
      console.warn('[ws] no standalone host reachable; staying in mock mode', e);
    });
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

main().catch(console.error);
