import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Condition,
  createdAt,
  index,
  OrderDirection,
  pk,
  Repository,
  table,
  updatedAt,
  uuid,
} from "@decaf-ts/core";
import {
  TaskBackoffModel,
  TaskEventModel,
  TaskModel,
  TaskStatus,
} from "@decaf-ts/core/tasks";
import { date, model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { NanoAdapter, NanoRepository } from "../../src";
import {
  cleanupNanoTestResources,
  createNanoTestResources,
} from "../helpers/nano";

jest.setTimeout(180000);

Model.setBuilder(Model.fromModel);

const unique = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const adapterConfig = (resources: any) => ({
  couchUser: resources.user,
  couchPassword: resources.password,
  host: resources.host,
  dbName: resources.dbName,
  protocol: resources.protocol,
});

function spyOnFind(adapter: any, onFind?: () => void) {
  const client = adapter.client;
  const originalFind = client.find.bind(client);
  const warnings: string[] = [];
  const spy = jest.spyOn(client, "find").mockImplementation(async (query: any) => {
    onFind?.();
    const response = await originalFind(query);
    if (response?.warning) warnings.push(String(response.warning));
    return response;
  });
  return { warnings, restore: () => spy.mockRestore() };
}

@table("nano_warning_matrix_model")
@model()
class WarningMatrixModel extends BaseModel {
  @pk()
  @uuid()
  id!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  name!: string;

  @date()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  ts!: Date;

  @createdAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  @updatedAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  updatedAt!: Date;

  constructor(arg?: ModelArg<WarningMatrixModel>) {
    super(arg);
  }
}

describe("Nano index lifecycle and find-warning matrix", () => {
  it("registers a task model after initialize on an alias != flavour adapter and indexes before the first query", async () => {
    const resources = await createNanoTestResources("nano_lifecycle_alias");
    const alias = unique("nano_task_alias");
    const adapter = new NanoAdapter(adapterConfig(resources), alias);
    try {
      expect(adapter.alias).toBe(alias);
      expect(adapter.alias).not.toBe(adapter.flavour);

      await adapter.initialize();
      const repo = Repository.forModel<TaskModel, NanoRepository<TaskModel>>(
        TaskModel,
        alias
      );
      let indexedBeforeFirstFind = false;
      let findCount = 0;
      const { warnings, restore } = spyOnFind(adapter, () => {
        findCount += 1;
        if (findCount === 1) {
          indexedBeforeFirstFind = (adapter as any)._indexedModels.has(
            TaskModel
          );
        }
      });
      try {
        await repo.create(
          new TaskModel({
            classification: unique("nano-lifecycle-task"),
            maxAttempts: 1,
            backoff: new TaskBackoffModel(),
            status: TaskStatus.PENDING,
          })
        );
        const selected = await repo
          .select()
          .where(repo.attr("status").eq(TaskStatus.PENDING))
          .orderBy("status", OrderDirection.ASC)
          .limit(10)
          .execute();
        expect(selected.length).toBeGreaterThan(0);
        expect(indexedBeforeFirstFind).toBe(true);
        expect((adapter as any)._indexedModels.has(TaskModel)).toBe(true);
        expect((adapter as any)._registeredModels.has(TaskModel)).toBe(true);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupNanoTestResources(resources);
    }
  });

  it("re-initializes idempotently and indexes only newly registered models", async () => {
    const resources = await createNanoTestResources("nano_lifecycle_idem");
    const alias = unique("nano_idem_alias");
    const adapter = new NanoAdapter(adapterConfig(resources), alias);
    const originalIndex = (adapter as any).index.bind(adapter);
    const indexSpy = jest.fn(async (...models: any[]) =>
      originalIndex(...models)
    );
    (adapter as any).index = indexSpy;
    try {
      Repository.forModel<TaskModel, NanoRepository<TaskModel>>(
        TaskModel,
        alias
      );
      await adapter.initialize();
      expect(indexSpy.mock.calls.flat()).toContain(TaskModel);
      const callsAfterFirstInit = indexSpy.mock.calls.length;

      await expect(adapter.initialize()).resolves.toBeUndefined();
      expect(indexSpy.mock.calls.length).toBe(callsAfterFirstInit);

      Repository.forModel<TaskEventModel, NanoRepository<TaskEventModel>>(
        TaskEventModel,
        alias
      );
      await (adapter as any).settleIndexes();
      expect(indexSpy.mock.calls.flat()).toContain(TaskEventModel);
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskModel)
      ).toHaveLength(1);

      await expect(adapter.initialize()).resolves.toBeUndefined();
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskModel)
      ).toHaveLength(1);
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskEventModel)
      ).toHaveLength(1);
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupNanoTestResources(resources);
    }
  });

  it("runs query, date, and pagination paths without CouchDB find warnings", async () => {
    const resources = await createNanoTestResources("nano_warning_matrix");
    const alias = unique("nano_matrix_alias");
    const adapter = new NanoAdapter(adapterConfig(resources), alias);
    try {
      await adapter.initialize();
      const repo = Repository.forModel<WarningMatrixModel, NanoRepository<WarningMatrixModel>>(
        WarningMatrixModel,
        alias
      );
      await (adapter as any).settleIndexes();
      const base = Date.UTC(2025, 0, 1);
      await repo.createAll([
        new WarningMatrixModel({
          name: "alpha",
          ts: new Date(base),
        }),
        new WarningMatrixModel({
          name: "beta",
          ts: new Date(base + 86_400_000),
        }),
        new WarningMatrixModel({
          name: "gamma",
          ts: new Date(base + 172_800_000),
        }),
      ]);

      const { warnings, restore } = spyOnFind(adapter);
      try {
        const queried = await repo
          .select()
          .where(repo.attr("name").eq("alpha"))
          .orderBy("name", OrderDirection.ASC)
          .limit(10)
          .execute();
        expect(queried).toHaveLength(1);

        const dated = await repo
          .select()
          .where(
            Condition.attribute<WarningMatrixModel>("ts")
              .gte(new Date(base))
              .and(
                Condition.attribute<WarningMatrixModel>("ts").lte(
                  new Date(base + 86_400_000)
                )
              )
          )
          .orderBy("ts", OrderDirection.ASC)
          .execute();
        expect(dated).toHaveLength(2);

        const paged = await repo.paginateBy(
          "createdAt",
          OrderDirection.ASC,
          { offset: 1, limit: 2 }
        );
        expect(paged.data.length).toBeGreaterThan(0);
        expect((adapter as any)._indexedModels.has(WarningMatrixModel)).toBe(
          true
        );
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupNanoTestResources(resources);
    }
  });
});
