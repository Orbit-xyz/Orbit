import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = path.join(frontendDir, "src");

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return /\.(?:js|jsx|ts|tsx)$/.test(entry.name) ? [entryPath] : [];
  });
}

function documentedVariables() {
  const example = fs.readFileSync(path.join(frontendDir, ".env.example"), "utf8");
  return [...example.matchAll(/^([A-Z0-9_]+)=/gm)].map(([, name]) => name);
}

describe("frontend .env.example", () => {
  it("documents every NEXT_PUBLIC variable read by the frontend", () => {
    const reads = new Set();
    for (const file of sourceFiles(sourceDir)) {
      const source = fs.readFileSync(file, "utf8");
      for (const [, name] of source.matchAll(/process\.env\.(NEXT_PUBLIC_[A-Z0-9_]+)/g)) reads.add(name);
    }

    const documented = new Set(documentedVariables());
    assert.deepEqual([...reads].filter((name) => !documented.has(name)).sort(), []);
  });

  it("lists each environment variable once", () => {
    const variables = documentedVariables();
    assert.equal(variables.length, new Set(variables).size);
  });
});
