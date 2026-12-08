#!/usr/bin/env node
// Prune a `pnpm deploy --prod` folder down to packages actually reachable at runtime.
//
// Why this exists: pnpm resolves OPTIONAL peer dependencies against devDependencies
// (e.g. @prisma/client -> prisma CLI -> React, Prisma Studio, mysql2, pglite...) and
// `deploy --prod` ships them. That made the auth-service image 500 MB instead of ~190 MB.
//
// How: pnpm's layout is `node_modules/.pnpm/<id>/node_modules/<name>` with each package's
// own deps linked as siblings in that same `node_modules`. Starting from the top-level
// links (the app's direct deps), follow `dependencies` + `optionalDependencies` only
// (never peers or devDependencies), collect the real directories, delete the rest.
//
// Usage: node scripts/docker/prune-deploy.mjs /prod/app
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const appDir = resolve(process.argv[2] ?? ".");
const nodeModules = join(appDir, "node_modules");
const store = join(nodeModules, ".pnpm");
if (!existsSync(store)) {
  console.log("no .pnpm store found, nothing to prune");
  process.exit(0);
}

/** List package dirs in a node_modules folder, expanding @scopes. */
function listPackages(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === ".pnpm" || entry === ".bin" || entry === ".modules.yaml") continue;
    if (entry.startsWith("@")) {
      for (const sub of readdirSync(join(dir, entry))) out.push(join(dir, entry, sub));
    } else {
      out.push(join(dir, entry));
    }
  }
  return out;
}

const keep = new Set();
const queue = [];
function visit(dir) {
  let real;
  try {
    real = realpathSync(dir);
  } catch {
    return; // dangling link
  }
  if (keep.has(real)) return;
  keep.add(real);
  queue.push(real);
}

for (const pkgDir of listPackages(nodeModules)) visit(pkgDir);

while (queue.length > 0) {
  const pkgDir = queue.pop();
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  } catch {
    continue;
  }
  const deps = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
  for (const dep of deps) {
    // Where pnpm links a dependency of this package:
    //   unscoped: <id>/node_modules/<pkg>         -> sibling at ../<dep>
    //   scoped:   <id>/node_modules/@s/<pkg>      -> sibling at ../../<dep>
    //   nested:   <pkg>/node_modules/<dep>        (workspace packages, bundled deps)
    const candidates = [
      join(pkgDir, "node_modules", dep),
      join(pkgDir, "..", dep),
      join(pkgDir, "..", "..", dep),
    ];
    const found = candidates.find((c) => existsSync(c));
    if (found) visit(found);
  }
}

let removed = 0;
let freedBytes = 0;
function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}

for (const id of readdirSync(store)) {
  const entryDir = join(store, id);
  if (id === "node_modules" || id === "lock.yaml" || !statSync(entryDir).isDirectory()) continue;
  const prefix = entryDir + sep;
  const reachable = [...keep].some((real) => real.startsWith(prefix));
  if (!reachable) {
    freedBytes += dirSize(entryDir);
    rmSync(entryDir, { recursive: true, force: true });
    removed += 1;
  }
}

console.log(
  `prune-deploy: kept ${keep.size} packages, removed ${removed} store entries, freed ${(freedBytes / 1_048_576).toFixed(0)} MB`,
);
