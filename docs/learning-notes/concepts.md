# Learning Notes – Concepts

A running glossary. Each entry is added the day the concept is implemented, with a pointer to the code.

## Phase 1

### Capacity estimation
Back-of-envelope math to find the *shape* of a system before designing it. For FoodFlow: ~25 orders/s peak,
~1,200 reads/s peak, 50:1 read/write ratio → caching matters more than write scaling.
See [system-overview.md §5](../architecture/system-overview.md#5-capacity-estimation-back-of-envelope).

### Database-per-service
Each service owns its tables and nobody else may read them. Cross-service data is obtained via API or events.
Why: independent deployability and schema evolution. Cost: no cross-service joins or transactions → sagas.

### Questions vs facts (sync vs async)
HTTP for things that need an answer now; Kafka for things that happened. See [communication.md](../architecture/communication.md).

### Dual-write problem
Writing to a DB and publishing to a broker are two systems; one can succeed while the other fails. Solved by the
Transactional Outbox pattern (Phase 6).

### Saga
A sequence of local transactions across services, each publishing an event that triggers the next, with compensating
actions to undo earlier steps on failure. Choreography = event-driven, no central brain. Orchestration = one
coordinator issues commands.

### CQRS
Command Query Responsibility Segregation: write model (Restaurant/Menu DBs) and read model (Search DB) are
different, kept in sync by events. Reads scale and shape independently of writes; cost is eventual consistency.

## Phase 2

### Monorepo with pnpm workspaces (Milestone 2.1)
One git repo, many packages, each with its own `package.json`. `pnpm-workspace.yaml` declares the globs
(`apps/*`, `services/*`, `packages/*`). Shared code in `packages/*` is consumed as `workspace:*` dependencies, which
pnpm symlinks instead of downloading. Trade-off vs polyrepo: atomic cross-package changes and one CI, at the cost of
one big repo and the discipline to keep services independently buildable.

### Why pnpm (vs npm / yarn)
pnpm stores every package version once on disk in a content-addressable store and hard-links it into projects. With
11 services sharing Express, Pino, Prisma, that is a large disk and install-time saving. More importantly,
`hoist: false` means a service can only import what it declares, so a Dockerfile that copies one service's
`node_modules` works. npm hoists everything to the root, which hides missing dependencies until the container breaks.

### pnpm 11 build-script gate (`allowBuilds`)
pnpm refuses to run dependency `postinstall` scripts unless allowed in `pnpm-workspace.yaml`. This is supply-chain
defence: a compromised transitive package cannot execute code on install. We allow `esbuild` only.

### TypeScript base config (`tsconfig.base.json`)
Every package `extends` the base and only overrides `rootDir`/`outDir`. Key choices: `module: NodeNext` (native ESM
on Node 22), full `strict` plus `noUncheckedIndexedAccess` (array/record access returns `T | undefined`, which
catches real bugs in event handlers), `verbatimModuleSyntax` (forces `import type`, so type-only imports are erased
and never cause runtime circular imports), `isolatedModules` (each file compiles alone, required by esbuild/tsx).

### Toolchain
`tsc` type-checks and emits for production images. `tsx` runs TypeScript directly in dev with watch mode (it is
esbuild underneath; no type-checking, so `typecheck` is a separate script). `vitest` for tests.

*(entries continue as we build)*
