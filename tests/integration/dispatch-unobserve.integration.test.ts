import { it } from "@decaf-ts/for-testing";
import { Observer } from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import { NanoAdapter, NanoRepository } from "../../src";
import { NanoDispatch } from "../../src/NanoDispatch";
import { TestModel } from "../TestModel";
import {
  createNanoTestResources,
  cleanupNanoTestResources,
} from "../helpers/nano";

/**
 * Lifecycle coverage for `NanoDispatch` after the core dispatch fix.
 *
 * The continuous changes feed invokes `changeHandler` asynchronously. A change
 * already in flight when the last observer leaves still runs after
 * `Adapter.unObserve()` cleared `dispatch.adapter` synchronously, so the
 * handler must not dereference it. (Same failure class as DECAF-895 in
 * for-typeorm, whose CouchDB sibling is for-nano.)
 */

Model.setBuilder(Model.fromModel);

jest.setTimeout(50000);

describe("NanoDispatch un-observe lifecycle", () => {
  let adapter: NanoAdapter;
  let repo: NanoRepository<TestModel>;
  let resources: Awaited<ReturnType<typeof createNanoTestResources>>;

  beforeAll(async () => {
    resources = await createNanoTestResources("dispatch_unobserve");
    adapter = new NanoAdapter({
      couchUser: resources.user,
      couchPassword: resources.password,
      host: resources.host,
      dbName: resources.dbName,
      protocol: resources.protocol,
    });
    await adapter.initialize();
    repo = new NanoRepository(adapter, TestModel);
  });

  afterAll(async () => {
    await adapter.shutdown();
    await cleanupNanoTestResources(resources);
  });

  it("ignores a change callback delivered after the dispatch lost its adapter", async () => {
    const observer: Observer = { refresh: () => Promise.resolve() };
    const unobserve = repo.observe(observer);

    const dispatch = (adapter as any).dispatch as NanoDispatch;
    expect(dispatch).toBeDefined();

    const created = await repo.create(
      new TestModel({
        id: Date.now(),
        name: "dispatch-unobserve",
        nif: "123456789",
      })
    );

    // Last observer leaves: `Adapter.unObserve()` clears `dispatch.adapter`
    // synchronously, while a change callback may still be in flight.
    unobserve();
    expect((dispatch as any).adapter).toBeUndefined();

    // A late change event must be ignored, not throw from `this.adapter.context`.
    await expect(
      (dispatch as any).changeHandler(null, [])
    ).resolves.toBeUndefined();

    await repo.delete(created.id as number);
  });
});
