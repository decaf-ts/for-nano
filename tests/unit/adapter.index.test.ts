import { it } from "@decaf-ts/for-testing";
import {
  column,
  index,
  OrderDirection,
  pk,
  table,
  view,
} from "@decaf-ts/core";
import {
  Model,
  model,
  ModelArg,
} from "@decaf-ts/decorator-validation";
import { generateIndexes, generateViews } from "@decaf-ts/for-couchdb";
import { NanoAdapter } from "../../src";

Model.setBuilder(Model.fromModel);

@table("nano_index_fixture")
@model()
class NanoIndexFixture extends Model {
  @pk()
  id!: string;

  @column()
  @index([OrderDirection.ASC])
  @view({ name: "by_status", ddoc: "nano_view_a" })
  status!: string;

  @column()
  @view({ name: "by_value", ddoc: "nano_view_b" })
  value?: string;

  constructor(arg?: ModelArg<NanoIndexFixture>) {
    super(arg);
  }
}

const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function buildAdapter(client: Record<string, any>) {
  const adapter = new NanoAdapter(
    {
      protocol: "http",
      couchUser: "u",
      couchPassword: "p",
      host: "h",
      dbName: unique("nano-mock-db"),
    } as any,
    unique("nano-mock-alias")
  );
  (adapter as any)._client = client;
  const log = {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    verbose: jest.fn(),
    silly: jest.fn(),
  };
  const stub = Object.assign(Object.create(null), log, {
    for: () => stub,
  });
  (adapter as any)._log = stub;
  const runIndex = async () => {
    await (adapter as any).index(NanoIndexFixture);
  };
  return { adapter, log, runIndex };
}

describe("NanoAdapter index lifecycle", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("skips indexes whose createIndex response is existing", async () => {
    const generated = generateIndexes([NanoIndexFixture]);
    const existingName = generated[0].name as string;
    const client = {
      createIndex: jest.fn(async (idx: any) =>
        idx.name === existingName
          ? { result: "existing" }
          : { result: "created" }
      ),
      insert: jest.fn(async () => ({ ok: true })),
      get: jest.fn(async () => ({ _rev: "1-existing" })),
    };
    const { runIndex, log } = buildAdapter(client);

    await runIndex();

    expect(client.createIndex).toHaveBeenCalledTimes(generated.length);
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining(`Index ${existingName} already exists; skipping`)
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("skips HTTP 409 and conflict/exists index errors and continues", async () => {
    const generated = generateIndexes([NanoIndexFixture]);
    const failures = [
      { status: 409, message: "conflict" },
      { statusCode: 409, error: "conflict" },
      { status: 400, error: "file_exists" },
    ];
    let createCalls = 0;
    const client = {
      createIndex: jest.fn(async () => {
        const failure = failures[createCalls];
        createCalls += 1;
        if (failure) throw failure;
        return { result: "created" };
      }),
      insert: jest.fn(async () => ({ ok: true })),
      get: jest.fn(async () => ({ _rev: "1-existing" })),
    };
    const { runIndex, log } = buildAdapter(client);

    await expect(runIndex()).resolves.toBeUndefined();

    expect(client.createIndex).toHaveBeenCalledTimes(generated.length);
    expect(log.debug).toHaveBeenCalledTimes(failures.length);
    for (const call of log.debug.mock.calls) {
      expect(String(call[0])).toContain("already exists; skipping");
    }
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs per-index and per-view failures and continues", async () => {
    const generated = generateIndexes([NanoIndexFixture]);
    const views = generateViews([NanoIndexFixture]);
    const failedIndexName = generated[0].name as string;
    let createCalls = 0;
    let insertCalls = 0;
    const client = {
      createIndex: jest.fn(async () => {
        createCalls += 1;
        if (createCalls === 1) throw { status: 400, message: "bad index" };
        return { result: "created" };
      }),
      insert: jest.fn(async () => {
        insertCalls += 1;
        if (insertCalls === 1) throw { status: 400, message: "bad view" };
        return { ok: true };
      }),
      get: jest.fn(async () => ({ _rev: "1-existing" })),
    };
    const { runIndex, log } = buildAdapter(client);

    await expect(runIndex()).resolves.toBeUndefined();

    expect(client.createIndex).toHaveBeenCalledTimes(generated.length);
    expect(client.insert).toHaveBeenCalledTimes(views.length);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining(String(failedIndexName))
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("bad index")
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to create view")
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("bad view")
    );
  });

  it("dedupes raw find warnings per query shape", async () => {
    const find = jest.fn(async () => ({
      docs: [],
      warning: "No matching index found",
    }));
    const warn = jest.fn();
    const { adapter } = buildAdapter({ find });
    (adapter as any).logCtx = jest.fn(() => ({
      log: { warn },
      ctxArgs: [],
    }));
    const queryA = { selector: { status: { $eq: "pending" } } } as any;
    const queryB = { selector: { topic: { $eq: "pending" } } } as any;

    await adapter.raw(queryA, true);
    await adapter.raw(queryA, true);
    expect(find).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Declare a matching @index");

    await adapter.raw(queryB, true);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
