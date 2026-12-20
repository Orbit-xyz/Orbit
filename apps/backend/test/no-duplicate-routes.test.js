import { describe, it, expect } from 'vitest';
import app from '../index.js';

// Express runs the first route that matches, so a second definition of the same
// method and path is dead code that looks live (#525).
function registeredRoutes(router) {
  const routes = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      routes.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return routes;
}

describe('route registration (#525)', () => {
  it('defines each method and path only once', () => {
    const routes = registeredRoutes(app.router || app._router);
    expect(routes.length).toBeGreaterThan(0);
    const duplicates = routes.filter((route, index) => routes.indexOf(route) !== index);
    expect([...new Set(duplicates)]).toEqual([]);
  });

  it('serves the wallet sign-in routes from one place', () => {
    const routes = registeredRoutes(app.router || app._router);
    for (const route of [
      'POST /auth/wallet/challenge',
      'POST /auth/wallet/verify',
      'GET /auth/wallet/session',
      'POST /auth/wallet/signout',
    ]) {
      expect(routes.filter((r) => r === route)).toHaveLength(1);
    }
  });
});
