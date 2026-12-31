// One compilation, two independently installable npm names. In particular, some
// Pulse clients load dist/core.js directly and older Meteor resolvers read core.js.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const destination = resolve(process.argv[2] ?? root);
mkdirSync(destination, { recursive: true });

function pack(cwd) {
  const [result] = JSON.parse(execFileSync("npm", [
    "pack", "--ignore-scripts", "--json", "--pack-destination", destination,
  ], { cwd, encoding: "utf8" }));
  console.log(result.filename);
  return result.files;
}

// npm selects the distributable files. Only the name changes in the second
// manifest, so the legacy package needs no registry alias or second dependency.
const files = pack(root);
const stage = mkdtempSync(join(tmpdir(), "mxvault-pack-"));
try {
  for (const { path } of files) {
    if (path === "package.json") continue;
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, path), target);
  }
  const legacy = { ...manifest, name: "@mieweb/pulsevault" };
  writeFileSync(join(stage, "package.json"), JSON.stringify(legacy, null, 2) + "\n");
  pack(stage);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
