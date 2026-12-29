### How to Use

This guide shows practical examples for the public API of `@decaf-ts/for-nano` using the repository pattern.

Prerequisites:

- A reachable CouchDB server.
- Install: `npm i @decaf-ts/for-nano @decaf-ts/for-couchdb @decaf-ts/core @decaf-ts/db-decorators @decaf-ts/decorator-validation @decaf-ts/decoration nano`
- Importing from `@decaf-ts/for-nano` runs `NanoAdapter.decoration()` and registers the `nano` flavour.

---

## 0) Configure and initialize the NanoAdapter

`NanoConfig` requires `couchUser`, `couchPassword`, `host`, `protocol`, and `dbName`.

```ts
import { NanoAdapter } from "@decaf-ts/for-nano";

const adapter = new NanoAdapter({
  couchUser: "admin",
  couchPassword: "secret",
  host: "localhost:5984",
  protocol: "http",
  dbName: "app_db",
});

await adapter.initialize(); // creates indexes for flavour, alias, and repository-registered models
```

Repositories register their models with the adapter automatically, and `initialize()` indexes the union of those registered models with models registered for the adapter's flavour and alias. Index creation is idempotent and coalesced per model: existing indexes are skipped, per-model failures are logged without rejecting initialization, and `raw()` waits for pending index work to settle before running a query. The inherited CouchDB index planner only attaches CouchDB-valid candidates: every index field must be selector-constrained, fields before the first sort field must be strict equality (not `$in`), sort fields must be contiguous, and trailing fields must be constrained. A server warning from CouchDB is logged once per redacted query shape (literal selector values replaced by type tags such as `<string>` and `<number>`, so values are never logged) with a hint to declare a matching `@index` or set `use_index`. Dedup uses a bounded `BoundedWarningDedupSet` capped at `MAX_WARNING_DEDUP_KEYS = 1000` entries with oldest-key eviction, so a shape may log again after 1000 other distinct shapes evict it.

Optionally create the database and user through the static administration helpers before constructing the adapter:

```ts
import { NanoAdapter } from "@decaf-ts/for-nano";

const admin = NanoAdapter.connect("admin", "secret", "localhost:5984", "http");
await NanoAdapter.createDatabase(admin, "app_db");
await NanoAdapter.createUser(admin, "app_db", "app_user", "app_pass");
NanoAdapter.closeConnection(admin);
```

## 1) Define a model and resolve its repository

```ts
import { BaseModel, pk, table, Repository } from "@decaf-ts/core";
import { uses } from "@decaf-ts/decoration";
import { model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { NanoFlavour, NanoRepository } from "@decaf-ts/for-nano";

@uses(NanoFlavour)
@table("app_users")
@model()
class UserModel extends BaseModel {
  @pk({ type: "String", generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<UserModel>) {
    super(arg);
  }
}

const repo = Repository.forModel(UserModel) as NanoRepository<UserModel>;
// Equivalently: const repo = new NanoRepository(adapter, UserModel);
```

## 2) Flags with user context

`NanoFlags` requires a `user` object; the adapter supplies `user.name` from `couchUser` by default.

```ts
import type { NanoFlags } from "@decaf-ts/for-nano";

const flags: NanoFlags = {
  user: { name: "tester", roles: ["writer"] },
} as NanoFlags;
```

Pass flags to repository calls when you need to override context, for example `repo.override(flags).create(model)`.

`NanoFlags` also mirrors the CouchDB aggregate fallback flags: `aggregateFallback` (`"paged"` by default, or `"error"` to throw `QueryError` before any manual aggregate scan), `aggregateMaxDocs` (default `50000`; `0`, negative, or `Infinity` disables the guard), and `aggregatePageSize` (default `1000`). Nano inherits CouchDB view compilation and the bounded paginated Mango fallback through the shared `CouchDBStatement`: filtered aggregates and `groupBy` use server-side views where possible, and otherwise page with a deduplicated warning and `QueryError` guard instead of an unbounded full download. Pass them through `repo.override({ aggregateFallback: "error" })` or `adapter.Statement({ aggregateFallback: "error", aggregateMaxDocs: 10_000 })`.

## 3) CRUD: create and read

CouchDB revisions are stored in `PersistenceKeys.METADATA` transparently.

```ts
import { PersistenceKeys } from "@decaf-ts/core";

const created = await repo.create(new UserModel({ id: "user:1", name: "Ada" }));
// (created as any)[PersistenceKeys.METADATA] contains the revision string, e.g. "1-a"

const loaded = await repo.read("user:1");
console.log(loaded.name);
```

## 4) Bulk create and bulk read

```ts
const users = [
  new UserModel({ id: "user:2", name: "Lin" }),
  new UserModel({ id: "user:3", name: "Grace" }),
];
const createdMany = await repo.createAll(users);
const fetchedMany = await repo.readAll(["user:2", "user:3"]);
```

Bulk operations aggregate errors: a mixed success/failure response is surfaced as an `InternalError` describing failing items.

## 5) Update and updateAll

Updates need the current revision in metadata; the new revision is written back into metadata.

```ts
let u = await repo.read("user:1");
u.name = "Ada Lovelace";
u = await repo.update(u);

const u2 = await repo.read("user:2");
const u3 = await repo.read("user:3");
const updatedMany = await repo.updateAll([u2, u3]);
```

## 6) Delete and deleteAll

```ts
const deleted = await repo.delete("user:3");
const deletedMany = await repo.deleteAll(["user:1", "user:2"]);
```

## 7) Query with selectors

```ts
import { Condition, OrderDirection } from "@decaf-ts/core";

const all = await repo.select().execute();
const projected = await repo.select(["name"]).execute();

const nameEq = Condition.attribute<UserModel>("name").eq("Ada Lovelace");
const named = await repo.select().where(nameEq).execute();

// Ordering requires a matching CouchDB index (declare @index() or call adapter.initialize())
const ordered = await repo.select().orderBy(["name", OrderDirection.ASC]).execute();
```

## 8) Observe changes

Subscribing to a repository wires the adapter's `NanoDispatch` change feed internally.

```ts
import type { Observer } from "@decaf-ts/core";
import { OperationKeys } from "@decaf-ts/db-decorators";

const observer: Observer = {
  async refresh(table: string, operation: OperationKeys | string, ids: string[]) {
    if (operation.toString() === OperationKeys.DELETE.toString()) {
      console.log(`Deleted from ${table}:`, ids);
    }
  },
};

repo.observe(observer);
// ... later
repo.unObserve(observer);
```

## 9) Flavour and repository typing

```ts
import { NanoFlavour, VERSION } from "@decaf-ts/for-nano";

console.log(NanoFlavour); // "nano"
console.log("for-nano version:", VERSION);
```

## 10) createdBy/updatedBy handling

Importing `@decaf-ts/for-nano` registers the Nano-flavour decoration: fields decorated with `createdBy`/`updatedBy` are populated from `context.get("user")` (using `user.name` when an object is supplied). If no user is present in context, the handler throws `UnsupportedError`.

```ts
import { BaseModel, createdBy, pk, updatedBy } from "@decaf-ts/core";
import { model } from "@decaf-ts/decorator-validation";

class AuditModel extends BaseModel {
  @pk({ type: "String", generated: false })
  id!: string;

  @createdBy()
  createdBy!: string;

  @updatedBy()
  updatedBy!: string;
}
```

## 11) Administration helpers

Static helpers on `NanoAdapter` manage server resources. They are intended for setup scripts, tests, and environment bootstrap, not request handlers.

```ts
import { NanoAdapter } from "@decaf-ts/for-nano";

const con = NanoAdapter.connect("admin", "secret", "localhost:5984", "http");
await NanoAdapter.createDatabase(con, "app_db");
await NanoAdapter.createUser(con, "app_db", "app_user", "app_pass");
await NanoAdapter.deleteUser(con, "app_db", "app_user");
await NanoAdapter.deleteDatabase(con, "app_db");
NanoAdapter.closeConnection(con);
```

## Task Engine guardrails for migration orchestration

Migration runners and integration tests use a dedicated `RamAdapter` task engine whose alias never overlaps the adapters being migrated. `MigrationService.migrateAdapters` enforces this by rejecting runs where the task engine adapter alias is also a migration target. Keep the task engine isolated (for example `new RamAdapter({}, "decaf-cli-task-engine")`) and use `concurrency: 1` so version steps stay sequential.

```ts
import { RamAdapter } from "@decaf-ts/core/ram";
import { TaskService } from "@decaf-ts/core/tasks";

const taskEngineAdapter = new RamAdapter({}, "decaf-cli-task-engine");
const taskService = new TaskService();
await taskService.boot({
  adapter: taskEngineAdapter,
  workerId: "nano-migration-worker",
  leaseMs: 10_000,
  logTailMax: 250,
});
```

Reserve `leaseMs` for longer-running migrations, tune `pollMsBusy`/`pollMsIdle`, and attach a `TaskEventBus` if you want progress logs in CLI output. `taskService.track(taskId)` streams the same progress/log events the integration tests observe.

## Migration lifecycle and @migration semantics

`@migration` supports positional and options-object overloads. The options object form is:

```ts
import { AbsMigration, migration } from "@decaf-ts/core";
import { NanoAdapter } from "@decaf-ts/for-nano";

@migration("1.1.0-add-category-field", {
  precedence: "1.1.0",
  flavour: "nano",
  rules: [
    // rules receive (queryRunner, adapter, ctx); return false to skip the migration
    async (_qr, adapter) => {
      try {
        await adapter.client.get("for_nano_migration_products__p-1");
        return true;
      } catch {
        return false;
      }
    },
  ],
})
class AddCategoryMigration extends AbsMigration<NanoAdapter> {
  protected getQueryRunner(conn: any): any {
    return conn;
  }
  async up(): Promise<void> {}
  async down(): Promise<void> {}
  async migrate(): Promise<void> {
    // read documents and backfill the new required property
  }
}
```

- `reference`: the canonical label (usually the semver string) used for logging, precedence tokens, and version normalization.
- `precedence`: a constructor, reference string, or object pointing to another migration to force ordering; omit it for a non-versioned migration invoked by reference.
- `flavour`: limits execution to the Nano flavour.
- `rules`: async predicates `(qr, adapter, ctx)` that gate execution; a `false` result skips the migration without failing the run.

`MigrationService` expects per-flavour `retrieveLastVersion` and `setCurrentVersion` handlers. `taskMode: true` queues one `CompositeTask` per version and calls `setCurrentVersion` immediately after each version resolves; inline runs update the version only after the batch completes.

```ts
import { MigrationService } from "@decaf-ts/core";

const migrationService = await MigrationService.migrateAdapters([adapter], {
  toVersion: "1.1.0",
  flavours: ["nano"],
  taskMode: true,
  taskService,
  handlers: {
    nano: {
      retrieveLastVersion: async () => versions.nano,
      setCurrentVersion: async (version) => {
        versions.nano = version;
      },
    },
  },
});
await migrationService.track();
```

Failed versions leave the recorded version unchanged. `MigrationService.retry(taskId)` resets the failed `TaskModel` to `PENDING`, clears error/lease metadata, and re-enqueues the same version so a rerun continues at the correct semantic boundary. Integration suites use a schema change (new required property) plus data backfill in each version.

## FAQ / Known Issues

- **`NanoConfig` fields:** required fields are `couchUser`, `couchPassword`, `host`, `protocol`, and `dbName` (not `user`/`password`).
- **`@uses("nano")` vs flavour constant:** both work; `NanoFlavour` equals `"nano"` and `uses` is imported from `@decaf-ts/decoration`.
- **Why can't my model use `@pk({ type: String })` with a string value?** CouchDB document ids are strings; use `"String"` (or `String`) and `generated: false` when you provide ids yourself.
- **`createdBy`/`updatedBy` throw `UnsupportedError`:** the context has no `user`. Construct the adapter with `couchUser` or pass `flags: { user: { name: "..." } }`.
- **Bulk failure messages:** `createAll`/`updateAll`/`deleteAll` aggregate failures into an `InternalError`; inspect its message for the failing ids/statuses.
- **No dedicated `NanoSequence`:** `adapter.Sequence(...)` uses core's repository-backed sequence implementation.
- **Task engine alias collision:** keep the task engine on a `RamAdapter` alias that is not among the migrating adapters; `MigrationService.migrateAdapters` throws otherwise.

## Coding Principles

- group similar functionality in folders (analog to namespaces but without any namespace declaration)
- one class per file;
- one interface per file (unless interface is just used as a type);
- group types as other interfaces in a types.ts file per folder;
- group constants or enums in a constants.ts file per folder;
- group decorators in a decorators.ts file per folder;
- always import from the specific file, never from a folder or index file (exceptions for dependencies on other packages);
- prefer the usage of established design patters where applicable:
  - Singleton (can be an anti-pattern. use with care);
  - factory;
  - observer;
  - strategy;
  - builder;
  - etc;

## Release Documentation Hooks
Stay aligned with the automated release pipeline by reviewing [Release Notes](./workdocs/reports/RELEASE_NOTES.md) and [Dependencies](./workdocs/reports/DEPENDENCIES.md) after trying these recipes (updated on 2025-11-26).
