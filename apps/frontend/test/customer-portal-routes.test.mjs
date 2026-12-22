// #490: the customer portal once called POST /customer-portal/retry, a route the
// backend never served. This test fails whenever the frontend calls a
// /customer-portal/* route that apps/backend/customer-portal.js does not register.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CUSTOMER_PORTAL_ROUTES, PORTAL_SUBSCRIPTION_FIELDS, portalPath } from "../src/lib/customer-portal-api.ts";

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, "..", "src");
const BACKEND = join(here, "..", "..", "backend", "customer-portal.js");

// Routes registered by the backend: app.get('/customer-portal/...'), app.post(...).
function backendRoutes() {
  const source = readFileSync(BACKEND, "utf8");
  const routes = [];
  for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(\s*['"`](\/customer-portal\/[^'"`]+)['"`]/g)) {
    routes.push(match[2]);
  }
  return routes;
}

const toRegex = (route) => new RegExp("^" + route.replace(/:[a-z_]+/gi, "[^/]+") + "$");
const isServed = (path, routes) => routes.some((route) => toRegex(route).test(path));

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|js|jsx|mjs)$/.test(name) ? [full] : [];
  });
}

// Every /customer-portal/... literal in the frontend. Template placeholders and
// :params are replaced by a sample segment before matching.
function frontendPaths() {
  const paths = new Set();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/['"`](\/customer-portal\/[^'"`?\s]*)/g)) {
      paths.add(match[1].replace(/\$\{[^}]*\}/g, "sample").replace(/:[a-z_]+/gi, "sample"));
    }
  }
  return [...paths];
}

describe("customer portal routes (#490)", () => {
  const routes = backendRoutes();

  it("finds the backend routes", () => {
    assert.ok(routes.includes("/customer-portal/subscriptions"));
    assert.ok(routes.length >= 8);
  });

  it("serves every route in the shared portal API module", () => {
    for (const route of Object.values(CUSTOMER_PORTAL_ROUTES)) {
      assert.ok(routes.includes(route), `backend does not serve ${route}`);
    }
  });

  it("serves every /customer-portal path literal used by the frontend", () => {
    const paths = frontendPaths();
    assert.ok(paths.length > 0);
    for (const path of paths) {
      assert.ok(isServed(path, routes), `frontend calls ${path}, which the backend does not serve`);
    }
  });

  it("would catch a call to a route that does not exist", () => {
    assert.equal(isServed("/customer-portal/modify", routes), false);
    assert.equal(isServed("/customer-portal/retry-now", routes), false);
    assert.equal(isServed(portalPath(CUSTOMER_PORTAL_ROUTES.retry), routes), true);
  });

  it("fills route parameters", () => {
    assert.equal(portalPath(CUSTOMER_PORTAL_ROUTES.subscriptionPlans, { id: "abc" }), "/customer-portal/subscriptions/abc/plans");
    assert.throws(() => portalPath(CUSTOMER_PORTAL_ROUTES.subscriptionPlans));
  });

  it("lists every shared subscription field once", () => {
    assert.equal(new Set(PORTAL_SUBSCRIPTION_FIELDS).size, PORTAL_SUBSCRIPTION_FIELDS.length);
    assert.ok(PORTAL_SUBSCRIPTION_FIELDS.includes("access_ends_at"));
    assert.ok(PORTAL_SUBSCRIPTION_FIELDS.includes("failure"));
  });
});
