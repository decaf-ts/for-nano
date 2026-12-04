import { it } from "@decaf-ts/for-testing";
import { NotFoundError, OperationKeys } from "@decaf-ts/db-decorators";
import { model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { Metadata } from "@decaf-ts/decoration";
import {
  BaseModel,
  Cascade,
  cacheModelForPopulate,
  getPopulateKey,
  manyToOne,
  oneToMany,
  oneToOne,
  PersistenceKeys,
  populate,
  pk,
  table,
} from "@decaf-ts/core";

import { NanoAdapter, NanoRepository } from "../../src";
import { cleanupNanoTestResources } from "../helpers/nano";
import { setupNanoAdapter } from "../helpers/nanoSetup";

/**
 * Integration proof for the core populate-cache + cascade-update fix against a
 * live CouchDB (nano) database.
 *
 * Exercises the whole relation path against the real adapter (not a RAM fake):
 * parent create/update with children, cascade-update removal of one child,
 * same-context populate over the retained child only, cache-serving of the
 * retained child, failed-delete cache retention, and the SAA-2417
 * null/undefined single-relation contract.
 */

Model.setBuilder(Model.fromModel);

jest.setTimeout(500000);

@table("rel_cascade_image")
@model()
class CascadeImage extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  content!: string;

  constructor(arg?: ModelArg<CascadeImage>) {
    super(arg);
  }
}

@table("rel_cascade_owner")
@model()
class CascadeOwner extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<CascadeOwner>) {
    super(arg);
  }
}

@table("rel_cascade_child")
@model()
class CascadeChild extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<CascadeChild>) {
    super(arg);
  }
}

@table("rel_cascade_parent")
@model()
class CascadeParent extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @oneToOne(
    () => CascadeImage,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  single?: CascadeImage | string;

  @manyToOne(
    () => CascadeOwner,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  many?: CascadeOwner | string;

  @oneToMany(
    () => CascadeChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  children?: (CascadeChild | string)[];

  constructor(arg?: ModelArg<CascadeParent>) {
    super(arg);
  }
}

function descendants(ctx: any, acc: any[] = [], seen = new Set<any>()): any[] {
  if (!ctx || seen.has(ctx)) return acc;
  seen.add(ctx);
  acc.push(ctx);
  const kids: any[] = ctx.getOrUndefined?.("childContexts") || [];
  for (const kid of kids) descendants(kid, acc, seen);
  return acc;
}

function operationContext(
  root: any,
  operation: OperationKeys,
  modelCtor: any
): any {
  const nonRoot = descendants(root).filter((c) => c !== root);
  const operationMatches = nonRoot.filter(
    (c) => c.getOrUndefined?.("operation") === operation
  );
  const modelMatches = operationMatches.filter((c) => {
    const tables = c.getOrUndefined?.("affectedTables");
    return Array.isArray(tables)
      ? tables.includes(modelCtor)
      : tables === modelCtor;
  });
  const matches = modelMatches.length ? modelMatches : operationMatches;
  if (!matches.length) throw new Error(`No ${operation} context was created`);
  return matches[0];
}

function cacheOf(ctx: any): Record<string, any> {
  return ctx?.getOrUndefined?.("cacheForPopulate") || {};
}

function relationMeta(ctor: any, key: string): any {
  return Metadata.get(ctor, Metadata.key(PersistenceKeys.RELATIONS, key));
}

async function populateAsArray(
  repo: NanoRepository<any>,
  ctx: any,
  meta: any,
  key: string,
  ids: string[],
  parentCtor: any
): Promise<any[]> {
  const target: any = new parentCtor({ id: "populate-target" });
  target[key] = ids;
  await (populate as any).call(repo, ctx, meta, key, target);
  return target[key];
}

describe("Nano (CouchDB) cascade update + populate cache", () => {
  let adapter: NanoAdapter;
  let setup: Awaited<ReturnType<typeof setupNanoAdapter>>;
  let repo: NanoRepository<CascadeParent>;
  let imageRepo: NanoRepository<CascadeImage>;
  let ownerRepo: NanoRepository<CascadeOwner>;
  let childRepo: NanoRepository<CascadeChild>;

  let seq = 0;
  const uid = (prefix: string) => `${prefix}-${++seq}`;

  const newContext = (operation: OperationKeys, ctor: any) =>
    (adapter as any).context(operation, { cacheForPopulate: {} }, ctor);

  const exists = async (repository: NanoRepository<any>, id: string) => {
    try {
      await repository.read(id);
      return true;
    } catch (e: any) {
      if (e instanceof NotFoundError) return false;
      throw e;
    }
  };

  const createParent = async (children: string[]) => {
    const id = uid("p");
    const created = await repo.create(
      new CascadeParent({ id, name: `parent-${id}`, children })
    );
    expect(created.id).toBe(id);
    expect((created.children ?? []).length).toBe(children.length);
    for (const childId of children) {
      expect(await exists(childRepo, childId)).toBe(true);
    }
    return id;
  };

  beforeAll(async () => {
    setup = await setupNanoAdapter("rel_cascade_cache");
    adapter = setup.adapter;
    repo = new NanoRepository(adapter, CascadeParent);
    imageRepo = new NanoRepository(adapter, CascadeImage);
    ownerRepo = new NanoRepository(adapter, CascadeOwner);
    childRepo = new NanoRepository(adapter, CascadeChild);
  });

  afterAll(async () => {
    await cleanupNanoTestResources(setup.resources);
  });

  it("creates a parent with children and seeds the populate cache", async () => {
    const ctx = await newContext(OperationKeys.CREATE, CascadeParent);
    const id = uid("p");
    const c1 = uid("ch");
    const c2 = uid("ch");

    await repo.create(
      new CascadeParent({
        id,
        name: `parent-${id}`,
        children: [
          new CascadeChild({ id: c1, name: "child-c1" }),
          new CascadeChild({ id: c2, name: "child-c2" }),
        ],
      }),
      ctx
    );

    expect(await exists(childRepo, c1)).toBe(true);
    expect(await exists(childRepo, c2)).toBe(true);

    const opCtx = operationContext(ctx, OperationKeys.CREATE, CascadeParent);
    const cache = cacheOf(opCtx);
    const key = "children";
    expect(cache).toHaveProperty([
      getPopulateKey(CascadeParent.name, key, c1),
    ]);
    expect(cache).toHaveProperty([
      getPopulateKey(CascadeParent.name, key, c2),
    ]);
  });

  it("cascade update removes only the dropped child", async () => {
    const c1 = uid("ch");
    const c2 = uid("ch");
    await childRepo.create(new CascadeChild({ id: c1, name: "keep" }));
    await childRepo.create(new CascadeChild({ id: c2, name: "drop" }));
    const id = await createParent([c1, c2]);

    const ctx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id, name: `parent-${id}`, children: [c1] }),
      ctx
    );

    expect(await exists(childRepo, c1)).toBe(true);
    expect(await exists(childRepo, c2)).toBe(false);

    const read = await repo.read(id);
    expect((read.children ?? []).map((c: any) => `${c}`)).toEqual([c1]);

    const opCtx = operationContext(ctx, OperationKeys.UPDATE, CascadeParent);
    const cache = cacheOf(opCtx);
    const meta = relationMeta(CascadeParent, "children");

    const populated = await populateAsArray(
      repo,
      opCtx,
      { ...meta, populate: true },
      "children",
      [c1],
      CascadeParent
    );
    expect(populated.map((c: any) => c.id)).toEqual([c1]);
    expect(cache).toHaveProperty([
      getPopulateKey(CascadeParent.name, "children", c1),
    ]);
    expect(cache).not.toHaveProperty([
      getPopulateKey(CascadeParent.name, "children", c2),
    ]);
  });

  it("retained child stays cache-served in the same context", async () => {
    const c1 = uid("ch");
    const c2 = uid("ch");
    await childRepo.create(new CascadeChild({ id: c1, name: "db-c1" }));
    await childRepo.create(new CascadeChild({ id: c2, name: "db-c2" }));
    const id = await createParent([c1, c2]);

    const ctx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id, name: `parent-${id}`, children: [c1] }),
      ctx
    );

    const opCtx = operationContext(ctx, OperationKeys.UPDATE, CascadeParent);
    const key = getPopulateKey(CascadeParent.name, "children", c1);
    expect(cacheOf(opCtx)).toHaveProperty([key]);

    const sentinel = new CascadeChild({ id: c1, name: "served-from-cache" });
    opCtx.accumulate({
      cacheForPopulate: { ...cacheOf(opCtx), [key]: sentinel },
    });

    const meta = relationMeta(CascadeParent, "children");
    const populated = await populateAsArray(
      repo,
      opCtx,
      { ...meta, populate: true },
      "children",
      [c1],
      CascadeParent
    );
    expect(populated.length).toBe(1);
    expect((populated[0] as CascadeChild).name).toBe("served-from-cache");
  });

  it("failed cascade child delete keeps parent, child and populate cache intact", async () => {
    const c1 = uid("ch");
    await childRepo.create(new CascadeChild({ id: c1, name: "child" }));
    const id = await createParent([c1]);

    const ctx = await newContext(OperationKeys.DELETE, CascadeParent);
    const key = "children";
    await cacheModelForPopulate(
      ctx,
      new CascadeParent({ id, name: `parent-${id}` }),
      key,
      c1,
      new CascadeChild({ id: c1, name: "cached-child" })
    );

    const original = adapter.deleteAll.bind(adapter);
    const error = new Error("cascade child delete failure");
    const spy = jest
      .spyOn(adapter, "deleteAll")
      .mockImplementation(async (clazz: any, childIds: any, ...rest: any[]) => {
        if (clazz === CascadeChild) throw error;
        return (original as any)(clazz, childIds, ...rest);
      });

    try {
      await expect(repo.delete(id, ctx)).rejects.toThrow(error.message);
    } finally {
      spy.mockRestore();
    }

    expect(await exists(repo, id)).toBe(true);
    expect(await exists(childRepo, c1)).toBe(true);

    const opCtx = operationContext(ctx, OperationKeys.DELETE, CascadeParent);
    expect(cacheOf(opCtx)).toHaveProperty([
      getPopulateKey(CascadeParent.name, key, c1),
    ]);
  });

  it("cascade parent delete removes the child and evicts its cache entry", async () => {
    const c1 = uid("ch");
    await childRepo.create(new CascadeChild({ id: c1, name: "child" }));
    const id = await createParent([c1]);

    const ctx = await newContext(OperationKeys.DELETE, CascadeParent);
    await repo.delete(id, ctx);

    expect(await exists(repo, id)).toBe(false);
    expect(await exists(childRepo, c1)).toBe(false);

    const opCtx = operationContext(ctx, OperationKeys.DELETE, CascadeParent);
    expect(cacheOf(opCtx)).not.toHaveProperty([
      getPopulateKey(CascadeParent.name, "children", c1),
    ]);
  });

  it("oneToOne: null removes the link and deletes the orphan, undefined keeps it", async () => {
    const img1 = uid("img");
    const img2 = uid("img");
    await imageRepo.create(new CascadeImage({ id: img1, content: "one" }));
    await imageRepo.create(new CascadeImage({ id: img2, content: "two" }));

    const id = uid("p");
    const ctx = await newContext(OperationKeys.CREATE, CascadeParent);
    await repo.create(
      new CascadeParent({ id, name: `parent-${id}`, single: img1 }),
      ctx
    );
    expect((await repo.read(id)).single).toBe(img1);

    const nullCtx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id, name: `parent-${id}`, single: null }),
      nullCtx
    );
    expect((await repo.read(id)).single ?? undefined).toBeUndefined();
    expect(await exists(imageRepo, img1)).toBe(false);

    const keptId = uid("p");
    const keepCtx = await newContext(OperationKeys.CREATE, CascadeParent);
    await repo.create(
      new CascadeParent({ id: keptId, name: `parent-${keptId}`, single: img2 }),
      keepCtx
    );

    const undefCtx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id: keptId, name: `parent-${keptId}`, single: undefined }),
      undefCtx
    );
    expect((await repo.read(keptId)).single).toBe(img2);
    expect(await exists(imageRepo, img2)).toBe(true);

    const opCtx = operationContext(undefCtx, OperationKeys.UPDATE, CascadeParent);
    expect(cacheOf(opCtx)).toHaveProperty([
      getPopulateKey(CascadeParent.name, "single", img2),
    ]);
  });

  it("manyToOne: null removes the link but retains the parent, undefined keeps it", async () => {
    const owner1 = uid("own");
    const owner2 = uid("own");
    await ownerRepo.create(new CascadeOwner({ id: owner1, name: "one" }));
    await ownerRepo.create(new CascadeOwner({ id: owner2, name: "two" }));

    const id = uid("p");
    await repo.create(
      new CascadeParent({ id, name: `parent-${id}`, many: owner1 })
    );
    expect((await repo.read(id)).many).toBe(owner1);

    const nullCtx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id, name: `parent-${id}`, many: null }),
      nullCtx
    );
    expect((await repo.read(id)).many ?? undefined).toBeUndefined();
    expect(await exists(ownerRepo, owner1)).toBe(true);

    const keptId = uid("p");
    await repo.create(
      new CascadeParent({ id: keptId, name: `parent-${keptId}`, many: owner2 })
    );

    const undefCtx = await newContext(OperationKeys.UPDATE, CascadeParent);
    await repo.update(
      new CascadeParent({ id: keptId, name: `parent-${keptId}`, many: undefined }),
      undefCtx
    );
    expect((await repo.read(keptId)).many).toBe(owner2);

    const opCtx = operationContext(undefCtx, OperationKeys.UPDATE, CascadeParent);
    expect(cacheOf(opCtx)).toHaveProperty([
      getPopulateKey(CascadeParent.name, "many", owner2),
    ]);
  });
});
