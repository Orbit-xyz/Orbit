import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)

// Remove the retired background-sync worker (#502) and its cache from browsers that
// installed it. Only our own /sw.js registration is touched.
if ('serviceWorker' in navigator) {
  const retired = new URL('/sw.js', window.location.origin).href;
  navigator.serviceWorker.getRegistrations()
    .then((registrations) => Promise.all(registrations
      .filter((registration) => [registration.active, registration.waiting, registration.installing]
        .some((worker) => worker?.scriptURL === retired))
      .map((registration) => registration.unregister())))
    .catch(() => {});
  try {
    indexedDB.deleteDatabase('orbit_checkout_cache');
  } catch {
    // ignore
  }
}
