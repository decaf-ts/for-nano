import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Cascade,
  manyToOne,
  oneToMany,
  oneToOne,
  pk,
  table,
} from "@decaf-ts/core";
import { model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { prop } from "@decaf-ts/decoration";
import { CouchDBKeys } from "@decaf-ts/for-couchdb";

import { NanoAdapter, NanoRepository } from "../../src";
import { cleanupNanoTestResources } from "../helpers/nano";
import { setupNanoAdapter } from "../helpers/nanoSetup";

/**
 * Relation null/undefined semantics against a live CouchDB (nano) database.
 *
 * - oneToOne / manyToOne: `null` removes the link, `undefined` keeps it.
 * - oneToMany: `null` behaves like `[]`, `undefined` keeps the links, an
 *   array of pks replaces them.
 *
 * CouchDB stores list relations as arrays of primary keys in the parent
 * document, so the framework-level semantics are exercised end to end.
 */

Model.setBuilder(Model.fromModel);

jest.setTimeout(500000);

@table("rel_null_image")
@model()
class NullRelImage extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  content!: string;

  constructor(arg?: ModelArg<NullRelImage>) {
    super(arg);
  }
}

@table("rel_null_owner")
@model()
class NullRelOwner extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<NullRelOwner>) {
    super(arg);
  }
}

@table("rel_null_child")
@model()
class NullRelChild extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @manyToOne(
    () => NullRelParent,
    { update: Cascade.NONE, delete: Cascade.NONE },
    false
  )
  parent?: NullRelParent | string;

  constructor(arg?: ModelArg<NullRelChild>) {
    super(arg);
  }
}

@table("rel_null_parent")
@model()
class NullRelParent extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @prop()
  note?: string;

  @oneToOne(
    () => NullRelImage,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  single?: NullRelImage | string;

  @manyToOne(
    () => NullRelOwner,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  many?: NullRelOwner | string;

  @oneToMany(
    () => NullRelChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  children?: (NullRelChild | string)[];

  constructor(arg?: ModelArg<NullRelParent>) {
    super(arg);
  }
}

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;

const parent = (
  id: string,
  extra: Partial<Record<keyof NullRelParent, any>> = {}
) => new NullRelParent({ id, name: `parent-${id}`, ...extra } as any);

describe("Nano (CouchDB) relation null/undefined semantics", () => {
  let adapter: NanoAdapter;
  let setup: Awaited<ReturnType<typeof setupNanoAdapter>>;
  let repo: NanoRepository<NullRelParent>;
  let imageRepo: NanoRepository<NullRelImage>;
  let ownerRepo: NanoRepository<NullRelOwner>;
  let childRepo: NanoRepository<NullRelChild>;

  beforeAll(async () => {
    setup = await setupNanoAdapter("rel_null_semantics");
    adapter = setup.adapter;
    repo = new NanoRepository(adapter, NullRelParent);
    imageRepo = new NanoRepository(adapter, NullRelImage);
    ownerRepo = new NanoRepository(adapter, NullRelOwner);
    childRepo = new NanoRepository(adapter, NullRelChild);
  });

  afterAll(async () => {
    await cleanupNanoTestResources(setup.resources);
  });

  const rawDoc = async (id: string) => {
    const db = setup.resources.connection.use(setup.resources.dbName);
    return db.get(`rel_null_parent${CouchDBKeys.SEPARATOR}${id}`);
  };

  const createWithRelations = async () => {
    const pid = uid("p");
    const imageId = uid("img");
    const ownerId = uid("own");
    const childId = uid("ch");

    await imageRepo.create(new NullRelImage({ id: imageId, content: "img" }));
    await ownerRepo.create(new NullRelOwner({ id: ownerId, name: "owner" }));

    const created = await repo.create(
      parent(pid, {
        single: imageId,
        many: ownerId,
        children: [new NullRelChild({ id: childId, name: "child" })],
      })
    );
    expect(created.single).toBe(imageId);
    expect(created.many).toBe(ownerId);
    expect((created.children ?? []).length).toBe(1);
    return { pid, imageId, ownerId, childId };
  };

  it("oneToOne: null removes the value, undefined keeps it", async () => {
    const { pid, imageId } = await createWithRelations();

    await repo.update(parent(pid, { single: null }));
    expect((await repo.read(pid)).single ?? undefined).toBeUndefined();
    // cascade (both guards CASCADE): the removed related row is deleted.
    await expect(imageRepo.read(imageId)).rejects.toBeDefined();

    const { pid: pid2, imageId: imageId2 } = await createWithRelations();
    await repo.update(parent(pid2, { single: undefined }));
    expect((await repo.read(pid2)).single).toBe(imageId2);

    expect(imageId).toBeDefined();
  });

  it("manyToOne: null removes the value, undefined keeps it", async () => {
    const { pid, ownerId } = await createWithRelations();

    await repo.update(parent(pid, { many: null }));
    expect((await repo.read(pid)).many ?? undefined).toBeUndefined();

    const { pid: pid2, ownerId: ownerId2 } = await createWithRelations();
    await repo.update(parent(pid2, { many: undefined }));
    expect((await repo.read(pid2)).many).toBe(ownerId2);

    expect(ownerId).toBeDefined();
  });

  it("oneToMany: null behaves like [] and undefined keeps the links", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { children: null }));
    expect(((await repo.read(pid)).children ?? []).length).toBe(0);

    const { pid: pid2 } = await createWithRelations();
    await repo.update(parent(pid2, { children: undefined }));
    expect(((await repo.read(pid2)).children ?? []).length).toBe(1);
  });

  it("oneToMany: an array of pks replaces the links", async () => {
    const { pid } = await createWithRelations();
    const extraId = uid("ch");
    await childRepo.create(new NullRelChild({ id: extraId, name: "extra" }));

    await repo.update(parent(pid, { children: [extraId] }));
    const read = await repo.read(pid);
    expect((read.children ?? []).length).toBe(1);
    expect(`${(read.children ?? [])[0]}`).toBe(extraId);
  });

  it("oneToOne: null omits the relation property from the stored document", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { single: null }));

    expect(await rawDoc(pid)).not.toHaveProperty("single");
  });

  it("manyToOne: null omits the relation property from the stored document", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { many: null }));

    expect(await rawDoc(pid)).not.toHaveProperty("many");
  });

  it("oneToMany: null keeps the property as an empty array", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { children: null }));

    const doc = await rawDoc(pid);
    expect(doc).toHaveProperty("children");
    expect(doc.children).toEqual([]);
  });

  it("regular properties set to null are omitted from the stored document", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { note: null }));

    expect(await rawDoc(pid)).not.toHaveProperty("note");
  });
});
