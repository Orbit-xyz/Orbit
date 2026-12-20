import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_PLAYGROUND_ENDPOINTS } from "../src/components/dashboard/api-playground-endpoints.ts";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendDir = path.resolve(frontendDir, "..", "backend");

function backendSources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return backendSources(entryPath);
    return entry.name.endsWith(".js") ? [fs.readFileSync(entryPath, "utf8")] : [];
  });
}

describe("API playground endpoints", () => {
  it("lists only GET routes registered by the backend", () => {
    const sources = backendSources(backendDir);
    for (const endpoint of API_PLAYGROUND_ENDPOINTS) {
      assert.match(endpoint.label, /^GET /);
      const registration = new RegExp(`app\\.get\\(\\s*['"]${endpoint.route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]`);
      assert.ok(sources.some((source) => registration.test(source)), `${endpoint.route} is not registered by the backend`);
    }
  });
});
