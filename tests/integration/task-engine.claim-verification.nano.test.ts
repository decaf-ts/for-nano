import { it } from "@decaf-ts/for-testing";
import { Model } from "@decaf-ts/decorator-validation";
import { ConflictError } from "@decaf-ts/db-decorators";
import { Logging } from "@decaf-ts/logging";
import {
  Adapter,
  CONDITIONAL_UPDATE_GUARD,
  Context,
  Repo,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import {
  TaskBackoffModel,
  TaskContext,
  TaskEngine,
  TaskEngineConfig,
  TaskHandler,
  TaskHandlerRegistry,
  TaskModel,
  TaskStatus,
  task,
} from "@decaf-ts/core/tasks";
import { NanoAdapter } from "../../src";
import {
  cleanupNanoTestResources,
  createNanoTestResources,
} from "../helpers/nano";

jest.setTimeout(120000);

type NanoResources = Awaited<ReturnType<typeof createNanoTestResources>>;

class InspectableTaskEngine<
  A extends Adapter<any, any, any, any>,
> extends TaskEngine<A> {
  public claimBatchWith(ctx: Context<any>) {
    return this.claimBatch(ctx);
  }

  public guardFor(task: TaskModel) {
    return this.buildClaimGuard(task);
  }

  public taskRepo() {
    return this.tasks;
  }
}

const backoff = () => new TaskBackoffModel();

const makeTask = (overrides: Partial<TaskModel> = {}) =>
  new TaskModel({
    classification:
      overrides.classification ??
      `nano-claim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    maxAttempts: overrides.maxAttempts ?? 1,
    backoff: overrides.backoff ?? backoff(),
    ...overrides,
  });

const makeConfig = <A extends Adapter<any, any, any, any>>(
  adapter: A,
  overrides: Partial<TaskEngineConfig<A>> = {}
): TaskEngineConfig<A> =>
  ({
    adapter,
    workerId: "nano-claim-worker",
    concurrency: 1,
    leaseMs: 10000,
    pollMsIdle: 20,
    pollMsBusy: 5,
    logTailMax: 50,
    streamBufferSize: 5,
    maxLoggingBuffer: 50,
    loggingBufferTruncation: 5,
    gracefulShutdownMsTimeout: 2000,
    ...overrides,
  }) as TaskEngineConfig<A>;

const makeEngine = <A extends Adapter<any, any, any, any>>(
  adapter: A,
  overrides: Partial<TaskEngineConfig<A>> = {},
  registry: TaskHandlerRegistry = new TaskHandlerRegistry()
) =>
  new InspectableTaskEngine<A>(
    makeConfig(adapter, { ...overrides, registry })
  );

const makeContext = () =>
  TaskEngine.createTaskContext().accumulate({
    logger: Logging.get(),
  }) as TaskContext;

const guardedContext = (guard: ConditionalUpdateGuard) =>
  new Context<any>().accumulate({
    logger: Logging.get(),
    [CONDITIONAL_UPDATE_GUARD]: guard,
  } as any);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const waitFor = async (
  predicate: () => Promise<boolean>,
  timeout = 30000,
  interval = 25
) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(interval);
  }
  throw new Error(`condition not met within ${timeout}ms`);
};

const adminUser = process.env.NANO_ADMIN_USER || "couchdb.admin";
const adminPassword = process.env.NANO_ADMIN_PASSWORD || "couchdb.admin";

const waitForTaskVisible = async (
  resources: NanoResources,
  id: string,
  timeout = 30000
) => {
  const auth = `Basic ${Buffer.from(`${adminUser}:${adminPassword}`).toString("base64")}`;
  const members = await fetch(
    `${resources.protocol}://${resources.host}/_membership`,
    { headers: { Authorization: auth, Accept: "application/json" } }
  ).then((r) => r.json());
  const n = Array.isArray(members?.cluster_nodes)
    ? members.cluster_nodes.length
    : 1;
  const docId = `${Model.tableName(TaskModel)}__${id}`;
  const url = `${resources.protocol}://${resources.host}/${encodeURIComponent(resources.dbName)}/${encodeURIComponent(docId)}?r=${n}`;
  await waitFor(async () => {
    const response = await fetch(url, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    return response.status === 200;
  }, timeout, 25);
};

const adapterFor = (
  resources: NanoResources,
  alias?: string
): NanoAdapter =>
  new NanoAdapter(
    {
      couchUser: resources.user,
      couchPassword: resources.password,
      host: resources.host,
      dbName: resources.dbName,
      protocol: resources.protocol,
    },
    alias ?? resources.dbName
  );

const repoFor = (adapter: NanoAdapter) =>
  new (adapter.repository())(adapter, TaskModel, true) as Repo<TaskModel>;

const withAdapter = async <T>(
  prefix: string,
  fn: (resources: NanoResources, adapter: NanoAdapter) => Promise<T>
): Promise<T> => {
  const resources = await createNanoTestResources(prefix);
  const adapter = adapterFor(resources);
  try {
    await adapter.initialize();
    return await fn(resources, adapter);
  } finally {
    await adapter.shutdown().catch(() => undefined);
    await cleanupNanoTestResources(resources);
  }
};

const withTwoAdapters = async <T>(
  prefix: string,
  fn: (
    resources: NanoResources,
    adapterA: NanoAdapter,
    adapterB: NanoAdapter
  ) => Promise<T>
): Promise<T> => {
  const resources = await createNanoTestResources(prefix);
  const adapterA = adapterFor(resources, `${resources.dbName}-a`);
  const adapterB = adapterFor(resources, `${resources.dbName}-b`);
  try {
    await adapterA.initialize();
    await adapterB.initialize().catch(() => undefined);
    return await fn(resources, adapterA, adapterB);
  } finally {
    await adapterB.shutdown().catch(() => undefined);
    await adapterA.shutdown().catch(() => undefined);
    await cleanupNanoTestResources(resources);
  }
};

const collectMango = (node: any, out?: {
  forbidden: string[];
  eq: Record<string, any>;
  lte: Record<string, any>;
}) => {
  const result = out ?? { forbidden: [], eq: {}, lte: {} };
  if (!node || typeof node !== "object") return result;
  if (Array.isArray(node)) {
    node.forEach((entry) => collectMango(entry, result));
    return result;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "$or" || key === "$nor") result.forbidden.push(key);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value as Record<string, any>);
      if (keys.includes("$eq")) result.eq[key] = (value as any).$eq;
      if (keys.includes("$lte")) result.lte[key] = (value as any).$lte;
      collectMango(value, result);
    } else if (Array.isArray(value)) {
      collectMango(value, result);
    }
  }
  return result;
};

const engineRuns: Record<string, number> = {};

@task("nano-claim-once")
class NanoClaimOnce extends TaskHandler<any, string> {
  async run(_: any, ctx: TaskContext) {
    engineRuns[ctx.taskId] = (engineRuns[ctx.taskId] ?? 0) + 1;
    await sleep(40);
    return "done";
  }
}

expect([NanoClaimOnce]).toBeDefined();

describe("Nano TaskEngine claim verification", () => {
  it("issues four per-branch indexed queries without OR/NOR or find warnings", async () => {
    await withAdapter("nano_claim_query", async (_resources, adapter) => {
      // Repository.forModel / repoFor registers TaskModel after initialize;
      // the adapter queues index creation and raw() settles it before querying.
      const repo = repoFor(adapter);
      const engine = makeEngine(adapter, { concurrency: 4 });
      const now = Date.now();
      const past = new Date(now - 60000);
      const future = new Date(now + 60000);
      const tasks: Array<[string, Partial<TaskModel>]> = [
        ["pending", { status: TaskStatus.PENDING }],
        [
          "retry-due",
          { status: TaskStatus.WAITING_RETRY, nextRunAt: past },
        ],
        ["retry-future", { status: TaskStatus.WAITING_RETRY, nextRunAt: future }],
        [
          "running-expired",
          {
            status: TaskStatus.RUNNING,
            leaseOwner: "dead",
            leaseExpiry: past,
          },
        ],
        [
          "running-active",
          {
            status: TaskStatus.RUNNING,
            leaseOwner: "live",
            leaseExpiry: future,
          },
        ],
        ["scheduled-due", { status: TaskStatus.SCHEDULED, scheduledTo: past }],
        [
          "scheduled-future",
          { status: TaskStatus.SCHEDULED, scheduledTo: future },
        ],
        ["succeeded", { status: TaskStatus.SUCCEEDED }],
      ];
      const created: TaskModel[] = [];
      for (const [name, overrides] of tasks) {
        created.push(
          await repo.create(
            makeTask({ classification: `nano-branch-${name}`, ...overrides })
          )
        );
      }
      const byClass = (name: string) =>
        created.find((t) => t.classification === `nano-branch-${name}`)!;
      const findClient = (adapter as any).client;
      const originalFind = findClient.find.bind(findClient);
      const findWarnings: string[] = [];
      const findSpy = jest
        .spyOn(findClient, "find")
        .mockImplementation(async (query: any) => {
          const response = await originalFind(query);
          if (response?.warning) findWarnings.push(String(response.warning));
          return response;
        });
      const originalRaw = adapter.raw.bind(adapter);
      const rawQueries: any[] = [];
      const rawSpy = jest
        .spyOn(adapter, "raw" as any)
        .mockImplementation(async (query: any, docsOnly = true, ...args: any[]) => {
          rawQueries.push(query);
          return (originalRaw as any)(query, docsOnly, ...args);
        });

      try {
        const claimed = await engine.claimBatchWith(makeContext());
        expect(claimed.map((t) => t.id)).toEqual([
          byClass("pending").id,
          byClass("retry-due").id,
          byClass("running-expired").id,
          byClass("scheduled-due").id,
        ]);

        expect(rawQueries).toHaveLength(4);
        for (const query of rawQueries) {
          const response: any = await (originalRaw as any)(
            query,
            false,
            makeContext()
          );
          expect(response?.warning).toBeUndefined();
        }

        const expected: Record<
          string,
          { range?: string; contains: string[] }
        > = {
          pending: { contains: [] },
          waiting_retry: { range: "nextRunAt", contains: ["nextRunAt"] },
          running: { range: "leaseExpiry", contains: ["leaseExpiry"] },
          scheduled: { range: "scheduledTo", contains: ["scheduledTo"] },
        };
        const seenStatuses: string[] = [];
        for (const query of rawQueries) {
          expect(query.limit).toBe(20);
          const collected = collectMango(query.selector);
          expect(collected.forbidden).toEqual([]);
          expect(collected.eq["??table"]).toBe("tasks");
          const status = collected.eq.status;
          expect(typeof status).toBe("string");
          seenStatuses.push(status);
          const spec = expected[status];
          expect(spec).toBeDefined();
          if (spec.range) {
            expect(collected.lte[spec.range]).toBeDefined();
            expect(Object.keys(collected.lte)).toEqual([spec.range]);
          } else {
            expect(collected.lte).toEqual({});
          }
          expect(query.use_index).toBeDefined();
          const hint = Array.isArray(query.use_index)
            ? query.use_index.join(" ")
            : String(query.use_index);
          expect(hint).toContain("tasks");
          expect(hint).toContain("status");
          for (const field of spec.contains) expect(hint).toContain(field);
        }
        expect(seenStatuses.sort()).toEqual(
          ["pending", "running", "scheduled", "waiting_retry"].sort()
        );
        expect(findWarnings).toEqual([]);
      } finally {
        findSpy.mockRestore();
        rawSpy.mockRestore();
      }
    });
  });

  it("claims one task exactly once across two engines on separate Nano adapters", async () => {
    await withTwoAdapters(
      "nano_claim_race",
      async (_resources, adapterA, adapterB) => {
        const repoA = repoFor(adapterA);
        const created = await repoA.create(
          makeTask({ classification: "nano-race-target" })
        );
        await waitForTaskVisible(_resources, created.id);
        const source = await repoA.read(created.id);
        const engineA = makeEngine(adapterA, { workerId: "nano-worker-a" });
        const engineB = makeEngine(adapterB, { workerId: "nano-worker-b" });

        const [claimedA, claimedB] = await Promise.all([
          engineA.claimBatchWith(makeContext()),
          engineB.claimBatchWith(makeContext()),
        ]);
        expect([...claimedA, ...claimedB]).toHaveLength(1);
        expect([claimedA.length, claimedB.length].sort()).toEqual([0, 1]);
        const winner = claimedA.length ? "nano-worker-a" : "nano-worker-b";
        const stored = await repoA.read(created.id);
        expect(stored.status).toBe(TaskStatus.RUNNING);
        expect(stored.leaseOwner).toBe(winner);
        expect(stored.attempt).toBe(source.attempt);
        expect(stored.leaseExpiry!.getTime()).toBeGreaterThan(Date.now());
      }
    );
  });

  it("does not execute a raced task twice when two Nano engines run", async () => {
    await withTwoAdapters(
      "nano_claim_exec",
      async (_resources, adapterA, adapterB) => {
        const registry = new TaskHandlerRegistry();
        const engineA = makeEngine(
          adapterA,
          { workerId: "nano-exec-a", concurrency: 2, pollMsIdle: 20 },
          registry
        );
        const engineB = makeEngine(
          adapterB,
          { workerId: "nano-exec-b", concurrency: 2, pollMsIdle: 20 },
          registry
        );
        const repo = engineA.taskRepo();
        const created = await engineA.push(
          makeTask({ classification: "nano-claim-once" })
        );
        engineRuns[created.id] = 0;
        try {
          await engineA.start();
          await engineB.start();
          await waitFor(async () => {
            const current = await repo.read(created.id);
            return [TaskStatus.SUCCEEDED, TaskStatus.FAILED].includes(
              current.status
            );
          });
          const stored = await repo.read(created.id);
          expect(stored.status).toBe(TaskStatus.SUCCEEDED);
          expect(engineRuns[created.id]).toBe(1);
        } finally {
          await engineA.stop();
          await engineB.stop();
        }
      }
    );
  });

  it("rejects a stale concurrent guarded update on Nano", async () => {
    await withTwoAdapters(
      "nano_claim_guard",
      async (_resources, adapterA, adapterB) => {
        const repoA = repoFor(adapterA);
        const repoB = repoFor(adapterB);
        const engine = makeEngine(adapterA);
        const original = await repoA.create(
          makeTask({ classification: "nano-guard-target" })
        );
        await waitForTaskVisible(_resources, original.id);
        const source = await repoA.read(original.id);
        const guard = engine.guardFor(source);
        const candidateA = new TaskModel({
          ...source,
          status: TaskStatus.RUNNING,
          leaseOwner: "winner-a",
          leaseExpiry: new Date(Date.now() + 5000),
        });
        const candidateB = new TaskModel({
          ...source,
          status: TaskStatus.RUNNING,
          leaseOwner: "winner-b",
          leaseExpiry: new Date(Date.now() + 5000),
        });

        const settled = await Promise.allSettled([
          repoA.update(candidateA, guardedContext(guard) as any),
          repoB.update(candidateB, guardedContext(guard) as any),
        ]);
        const fulfilled = settled.filter((r) => r.status === "fulfilled");
        const rejected = settled.filter(
          (r): r is PromiseRejectedResult => r.status === "rejected"
        );
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toBeInstanceOf(ConflictError);
        const stored = await repoA.read(original.id);
        const expectedOwner =
          fulfilled[0].status === "fulfilled"
            ? fulfilled[0].value.leaseOwner
            : null;
        expect(stored.status).toBe(TaskStatus.RUNNING);
        expect(stored.leaseOwner).toBe(expectedOwner);
      }
    );
  });
});
