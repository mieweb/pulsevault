// npm run test:packages uses real, isolated consumer installs. Keep the network
// dependency separate from the normal server unit tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };

test("MXVault and PulseVault install the same build with all consumer entry points", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mxvault-consumer-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const names = ["@mieweb/mxvault", "@mieweb/pulsevault"];
  const tarballs = names.map((name) =>
    resolve(import.meta.dirname, "..", name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz"),
  );
  const consumer = join(cwd, "package.json");
  writeFileSync(consumer, JSON.stringify({ private: true, type: "module" }));
  const peers = ["hono", "@hono/node-server"].map((name) => name + "@" + manifest.devDependencies[name]);
  execFileSync("npm", [
    "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", ...tarballs, ...peers,
  ], { cwd, stdio: "inherit" });

  const { resolve: resolveImport } = createRequire(consumer);
  const [primary, legacy] = names.map((name) => join(cwd, "node_modules", name));
  const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name).slice(dir.length + 1)).sort();
  const paths = files(primary);
  assert.deepEqual(files(legacy), paths);
  for (const path of paths) {
    if (path === "package.json") continue;
    assert.deepEqual(readFileSync(join(legacy, path)), readFileSync(join(primary, path)), path);
  }
  // Compile a consumer through the public types map as well as loading the JS.
  const sources = [];
  for (const name of names) {
    const dir = join(cwd, "node_modules", name);
    const installed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const source = join(cwd, name.split("/")[1] + ".mts");
    writeFileSync(source, [
      'import pulseVault, { mxVault } from "' + name + '";',
      'import "' + name + '/augment";',
      'import { createPulseVaultCore, createMXVaultCore } from "' + name + '/core";',
      'import { mxVaultHono } from "' + name + '/hono";',
      'import { createMXVaultMedia } from "' + name + '/media";',
    ].join("\n"));
    sources.push(source);
    assert.equal(installed.name, name);
    assert.equal(installed.version, manifest.version);
    // npm provenance checks the publishing repository for both package names.
    assert.equal(installed.repository.url, "git+https://github.com/mieweb/mxvault.git");
    assert.deepEqual(installed.pulseProtocol, manifest.pulseProtocol);
    assert.ok(paths.includes("protocol/schemas/capabilities.schema.json"));
    assert.ok(paths.includes("protocol/openapi.json"));
    assert.ok(paths.includes("dist/core.js"));
    assert.equal(resolveImport(name + "/assets/pulse-icon.svg"), join(dir, "assets/pulse-icon.svg"));
    for (const entry of ["", "core", "augment", "hono", "media"]) {
      const subpath = entry ? "/" + entry : "";
      const realPath = resolveImport(name + subpath);
      assert.equal(realPath, join(dir, "dist", (entry || "app") + ".js"));
      assert.ok(paths.includes("dist/" + (entry || "app") + ".d.ts"));
      const api = await import(pathToFileURL(realPath));
      if (entry) {
        // Meteor's fallback resolver uses the physical files at package root.
        assert.ok(paths.includes(entry + ".d.ts"));
        assert.deepEqual(Object.keys(await import(pathToFileURL(join(dir, entry + ".js")))), Object.keys(api));
      } else {
        assert.equal(typeof api.default, "function");
        assert.equal(api.default, api.pulseVault);
        assert.equal(typeof api.mxVault, "function");
      }
      if (entry === "hono") assert.equal(typeof api.mxVaultHono, "function");
      if (entry === "media") assert.equal(typeof api.createMXVaultMedia, "function");
      if (entry === "core") {
        assert.equal(typeof api.createPulseVaultCore, "function");
        assert.equal(typeof api.createMXVaultCore, "function");
      }
    }
  }
  execFileSync(process.execPath, [
    resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc"),
    "--noEmit", "--strict", "--skipLibCheck", "--module", "NodeNext", ...sources,
  ], { cwd, stdio: "inherit" });
});
