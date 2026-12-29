import "reflect-metadata";
import {
  ConflictError,
  InternalError,
  NotFoundError,
  OperationKeys,
} from "@decaf-ts/db-decorators";
import {
  BaseModel,
  CONDITIONAL_UPDATE_GUARD,
  Context,
  PersistenceKeys,
  pk,
  table,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import { CouchDBKeys } from "@decaf-ts/for-couchdb";
import { Model, model } from "@decaf-ts/decorator-validation";
import { Logging } from "@decaf-ts/logging";
import { NanoAdapter } from "../../src/adapter";

@table("crud_helper_nano")
@model()
class NanoCrudModel extends BaseModel {
  @pk()
  id!: string;
}

const tableName = Model.tableName(NanoCrudModel);
const qualifiedId = (id: string) =>
  `${tableName}${CouchDBKeys.SEPARATOR}${id}`;
const withRev = (model: Record<string, any>, rev: string) => {
  Object.defineProperty(model, PersistenceKeys.METADATA, { value: rev });
  return model;
};

function makeAdapter(overrides: any = {}) {
  const cfg = {
    couchUser: "u",
    couchPassword: "p",
    host: "h:5984",
    dbName: "db",
    protocol: "http",
  } as any;
  const adp = new NanoAdapter(cfg, `test-nano-crud-${Math.random()}`);
  (adp as any)._client = {
    insert: jest.fn(),
    bulk: jest.fn(),
    get: jest.fn(),
    fetch: jest.fn(),
    destroy: jest.fn(),
    createIndex: jest.fn(),
    find: jest.fn(),
    ...overrides,
  };
  return adp as any as NanoAdapter;
}

function ctx(extra: Record<string, any> = {}) {
  return new Context().accumulate({
    logger: Logging.get(),
    operation: OperationKeys.UPDATE,
    ...extra,
  } as any);
}

const guardedCtx = (guard: ConditionalUpdateGuard) =>
  ctx({ [CONDITIONAL_UPDATE_GUARD]: guard });

describe("NanoAdapter CRUD delegation regressions", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("create assigns metadata on success and normalizes thrown errors", async () => {
    const ok = makeAdapter({
      insert: jest.fn().mockResolvedValue({ ok: true, rev: "2-a" }),
    });
    const model: any = { name: "A" };
    const res = await ok.create(NanoCrudModel, "1", model, ctx());
    expect(res).toEqual(
      expect.objectContaining({
        name: "A",
        [CouchDBKeys.ID]: qualifiedId("1"),
      })
    );
    expect((res as any)[PersistenceKeys.METADATA]).toBe("2-a");

    const conflict = makeAdapter({
      insert: jest.fn().mockRejectedValue({ statusCode: 409, message: "conflict" }),
    });
    await expect(
      conflict.create(NanoCrudModel, "1", { name: "A" }, ctx())
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("createAll assigns metadata and aggregates bulk errors", async () => {
    const ok = makeAdapter({
      bulk: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: true, rev: "2-b" },
      ]),
    });
    const models: any[] = [{}, {}];
    const res = await ok.createAll(NanoCrudModel, ["1", "2"], models, ctx());
    expect((res[0] as any)[PersistenceKeys.METADATA]).toBe("1-a");
    expect((res[1] as any)[PersistenceKeys.METADATA]).toBe("2-b");

    const failing = makeAdapter({
      bulk: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: false, error: "conflict", reason: "exists" },
      ]),
    });
    await expect(
      failing.createAll(NanoCrudModel, ["1", "2"], [{}, {}], ctx())
    ).rejects.toThrow("el 1: conflict - exists");
  });

  it("read assigns metadata and normalizes missing documents", async () => {
    const ok = makeAdapter({
      get: jest.fn().mockResolvedValue({ _id: "tbl__1", _rev: "3-a" }),
    });
    const res = await ok.read(NanoCrudModel, "1", ctx());
    expect((res as any)[PersistenceKeys.METADATA]).toBe("3-a");

    const missing = makeAdapter({
      get: jest.fn().mockRejectedValue({ statusCode: 404, message: "missing" }),
    });
    await expect(missing.read(NanoCrudModel, "1", ctx())).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it("update without a guard uses insert, assigns metadata, and maps failures", async () => {
    const insert = jest.fn().mockResolvedValue({ ok: true, rev: "4-b" });
    const ok = makeAdapter({ insert });
    const model: any = withRev({ [CouchDBKeys.ID]: qualifiedId("1"), name: "B" }, "1-old");
    const res = await ok.update(NanoCrudModel, "1", model, ctx());
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "B",
        [CouchDBKeys.ID]: qualifiedId("1"),
        [CouchDBKeys.REV]: "1-old",
      })
    );
    expect((res as any)[PersistenceKeys.METADATA]).toBe("4-b");

    const failing = makeAdapter({
      insert: jest.fn().mockResolvedValue({ ok: false }),
    });
    await expect(
      failing.update(
        NanoCrudModel,
        "1",
        withRev({ [CouchDBKeys.ID]: qualifiedId("1") }, "1-old"),
        ctx()
      )
    ).rejects.toThrow(InternalError);
  });

  it("update with a guard uses the strict remote-HTTP path and Basic auth", async () => {
    const insert = jest.fn();
    const adapter = makeAdapter({ insert });
    const calls: any[] = [];
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        if (init.method === "GET") {
          return {
            status: 200,
            json: async () => ({ cluster: { n: 3 } }),
          } as any;
        }
        return {
          status: 201,
          json: async () => ({ ok: true, rev: "8-guarded" }),
        } as any;
      });

    const model: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), name: "C" },
      "1-old"
    );
    const res = await adapter.update(
      NanoCrudModel,
      "1",
      model,
      guardedCtx((() => true) as any)
    );

    expect(fetchSpy).toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect((res as any)[PersistenceKeys.METADATA]).toBe("8-guarded");
    expect(calls[0].url).toBe("http://h:5984/db/");
    expect(calls[1].url).toContain(
      `http://h:5984/db/${qualifiedId("1")}?w=3`
    );
    expect(String(calls[1].init.headers.Authorization)).toBe(
      `Basic ${Buffer.from("u:p").toString("base64")}`
    );
  });

  it("advertises conditional update support and rejects the CAS loser in concurrent guarded updates", async () => {
    const insert = jest.fn();
    const adapterA = makeAdapter({ insert });
    const adapterB = makeAdapter({ insert });
    expect(adapterA.supportsConditionalUpdate()).toBe(true);
    let putCount = 0;
    jest.spyOn(globalThis, "fetch").mockImplementation(async (url: any, init: any) => {
      if (init.method === "GET") {
        return {
          status: 200,
          json: async () => ({ cluster: { n: 3 } }),
        } as any;
      }
      putCount += 1;
      if (putCount === 1) {
        return {
          status: 201,
          json: async () => ({ ok: true, rev: "2-winner" }),
        } as any;
      }
      return {
        status: 409,
        json: async () => ({
          error: "conflict",
          reason: "Document update conflict.",
        }),
      } as any;
    });

    const guard = (() => true) as any;
    const modelA: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), leaseOwner: "worker-a" },
      "1-old"
    );
    const modelB: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), leaseOwner: "worker-b" },
      "1-old"
    );
    const settled = await Promise.allSettled([
      adapterA.update(NanoCrudModel, "1", modelA, guardedCtx(guard)),
      adapterB.update(NanoCrudModel, "1", modelB, guardedCtx(guard)),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictError);
    expect(insert).not.toHaveBeenCalled();
    expect(putCount).toBe(2);
  });

  it("falls back to insert when a guard is present but global fetch is unavailable", async () => {
    const insert = jest.fn().mockResolvedValue({ ok: true, rev: "5-fallback" });
    const adapter = makeAdapter({ insert });
    const originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = undefined;
    try {
      const model: any = withRev(
        { [CouchDBKeys.ID]: qualifiedId("1"), name: "fallback" },
        "1-old"
      );
      const res = await adapter.update(
        NanoCrudModel,
        "1",
        model,
        guardedCtx((() => true) as any)
      );
      expect(insert).toHaveBeenCalledTimes(1);
      expect((res as any)[PersistenceKeys.METADATA]).toBe("5-fallback");
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  it("updateAll assigns metadata and aggregates bulk errors", async () => {
    const ok = makeAdapter({
      bulk: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: true, rev: "2-b" },
      ]),
    });
    const models: any[] = [withRev({}, "1-old"), withRev({}, "2-old")];
    const res = await ok.updateAll(NanoCrudModel, ["1", "2"], models, ctx());
    expect((res[0] as any)[PersistenceKeys.METADATA]).toBe("1-a");
    expect((res[1] as any)[PersistenceKeys.METADATA]).toBe("2-b");

    const failing = makeAdapter({
      bulk: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: false, error: "unauthorized" },
      ]),
    });
    await expect(
      failing.updateAll(
        NanoCrudModel,
        ["1", "2"],
        [withRev({}, "1-old"), withRev({}, "2-old")],
        ctx()
      )
    ).rejects.toThrow("el 1: unauthorized");
  });

  it("delete reads the revision, destroys the document, and maps failures", async () => {
    const destroy = jest.fn().mockResolvedValue({ ok: true });
    const ok = makeAdapter({
      get: jest.fn().mockResolvedValue({ _id: qualifiedId("1"), _rev: "9-a" }),
      destroy,
    });
    const res = await ok.delete(NanoCrudModel, "1", ctx());
    expect(destroy).toHaveBeenCalledWith(qualifiedId("1"), "9-a");
    expect((res as any)[PersistenceKeys.METADATA]).toBe("9-a");

    const missing = makeAdapter({
      get: jest.fn().mockRejectedValue({ statusCode: 404, message: "missing" }),
    });
    await expect(missing.delete(NanoCrudModel, "1", ctx())).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});
