import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Condition,
  pk,
  Repository,
  table,
} from "@decaf-ts/core";
import {
  Model,
  model,
  ModelArg,
  required,
} from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import {
  count,
  distinct,
  groupBy,
  max,
  min,
  prefixRange,
  sum,
} from "@decaf-ts/for-couchdb";
import { NanoAdapter } from "../../src";
import { NanoFlavour } from "../../src/constants";
import {
  cleanupNanoTestResources,
  createNanoTestResources,
} from "../helpers/nano";

Model.setBuilder(Model.fromModel);

const DANGEROUS_KEYS = [
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
];

@uses(NanoFlavour)
@table("aggregate_paths_items")
@model()
class AggregatePathsItem extends BaseModel {
  @pk({ type: String })
  code!: string;

  @required()
  status!: string;

  @required()
  @count({ name: "count_by_counter", ddoc: "agg_paths" })
  @sum({ name: "sum_by_counter", ddoc: "agg_paths" })
  @min({ name: "min_by_counter", ddoc: "agg_paths" })
  @max({ name: "max_by_counter", ddoc: "agg_paths" })
  counter!: number;

  @required()
  @count({ name: "count_by_bucket", ddoc: "agg_paths" })
  @distinct({ name: "distinct_bucket", ddoc: "agg_paths" })
  @groupBy({ name: "group_by_bucket", ddoc: "agg_paths" })
  bucket!: string;

  @required()
  @groupBy({ name: "group_by_danger", ddoc: "agg_paths" })
  danger!: string;

  @required()
  plainBucket!: string;

  @required()
  @groupBy({
    name: "group_by_custom_map",
    ddoc: "agg_paths",
    map: "function (doc) { if (doc) emit(doc.customMapBucket, doc); }",
  })
  customMapBucket!: string;

  @required()
  @groupBy({
    name: "group_by_nodocs",
    ddoc: "agg_paths",
    returnDocs: false,
  })
  noDocsBucket!: string;

  @required()
  @groupBy({
    name: "group_by_custom_value",
    ddoc: "agg_paths",
    value: "counter",
  })
  customValueBucket!: string;

  @required()
  @count({
    name: "count_composite",
    ddoc: "agg_paths",
    key: ["compositeKey", "bucket"],
  })
  compositeKey!: number;

  @required()
  compositeBucket!: string;

  @required()
  @count({
    name: "count_conditional_active",
    ddoc: "agg_paths",
    condition: Condition.attribute<AggregatePathsItem>("status").eq("active"),
  })
  conditionalCounter!: number;

  @required()
  @count({
    name: "count_status_active",
    ddoc: "agg_paths",
    condition: Condition.attribute<AggregatePathsItem>("status").eq("active"),
  })
  activeKey!: string;

  @required()
  @count({
    name: "count_status_active_bucket_0",
    ddoc: "agg_paths",
    condition: Condition.attribute<AggregatePathsItem>("status")
      .eq("active")
      .and(
        Condition.attribute<AggregatePathsItem>("bucket").eq("bucket-0")
      ),
  })
  stricterKey!: string;

  @required()
  @count({
    name: "count_raw_condition",
    ddoc: "agg_paths",
    condition: "doc.status === 'active'",
  })
  rawConditionKey!: string;

  @required()
  @count({
    name: "count_docs_counter",
    ddoc: "agg_paths",
    returnDocs: true,
  })
  docCounter!: number;

  @required()
  @min({ name: "min_launched", ddoc: "agg_paths" })
  @max({ name: "max_launched", ddoc: "agg_paths" })
  launchedAt!: Date;

  constructor(arg?: ModelArg<AggregatePathsItem>) {
    super(arg);
  }
}

jest.setTimeout(120000);

describe("Nano repository aggregate view and fallback paths", () => {
  let resources: Awaited<ReturnType<typeof createNanoTestResources>>;
  let adapter: NanoAdapter;
  let repo: Repository<AggregatePathsItem, any>;
  let docs: AggregatePathsItem[];

  beforeAll(async () => {
    resources = await createNanoTestResources("aggpaths");
    adapter = new NanoAdapter({
      couchUser: resources.user,
      couchPassword: resources.password,
      host: resources.host,
      dbName: resources.dbName,
      protocol: resources.protocol,
    });
    await adapter.initialize();
    repo = Repository.forModel(AggregatePathsItem);

    const models = Array.from({ length: 20 }, (_, index) => {
      const bucket = `bucket-${index % 5}`;
      const danger = DANGEROUS_KEYS[index % DANGEROUS_KEYS.length];
      return new AggregatePathsItem({
        code: `item-${index}`,
        status: index % 2 === 0 ? "active" : "inactive",
        counter: index,
        bucket,
        danger,
        plainBucket: danger,
        customMapBucket: bucket,
        noDocsBucket: bucket,
        customValueBucket: bucket,
        compositeKey: index,
        compositeBucket: bucket,
        conditionalCounter: index,
        activeKey: "active-key",
        stricterKey: "strict-key",
        rawConditionKey: "raw-key",
        docCounter: index,
        launchedAt: new Date(2024, 0, index + 1),
      });
    });
    docs = await repo.createAll(models);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (resources) {
      try {
        await repo.deleteAll(docs.map((doc) => doc.code));
      } catch {
        // database removal below is authoritative cleanup
      }
    }
    await cleanupNanoTestResources(resources);
  });

  describe("golden aggregates", () => {
    it("keeps unfiltered aggregate result shapes and values", async () => {
      expect(await repo.count().execute()).toBe(20);
      expect(await repo.count("bucket").execute()).toBe(20);
      expect(await repo.count("bucket").distinct().execute()).toBe(5);
      expect(await repo.sum("counter").execute()).toBe(190);
      expect(await repo.avg("counter").execute()).toBeCloseTo(9.5);
      expect(await repo.min("counter").execute()).toBe(0);
      expect(await repo.max("counter").execute()).toBe(19);
      expect(await repo.min("launchedAt").execute()).toEqual(
        new Date(2024, 0, 1)
      );
      expect(await repo.max("launchedAt").execute()).toEqual(
        new Date(2024, 0, 20)
      );
      expect(
        await repo.distinct("bucket").execute()
      ).toEqual([
        "bucket-0",
        "bucket-1",
        "bucket-2",
        "bucket-3",
        "bucket-4",
      ]);
      const grouped = await repo.select().groupBy("bucket").execute();
      expect(Object.keys(grouped).sort()).toEqual([
        "bucket-0",
        "bucket-1",
        "bucket-2",
        "bucket-3",
        "bucket-4",
      ]);
      for (const key of Object.keys(grouped)) {
        expect(grouped[key]).toHaveLength(4);
      }
    });

    it("keeps filtered aggregate result shapes on compiled and fallback paths", async () => {
      expect(
        await repo
          .count("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("bucket").eq("bucket-2")
          )
          .execute()
      ).toBe(4);
      expect(
        await repo
          .sum("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").between(5, 10)
          )
          .execute()
      ).toBe(45);
      expect(
        await repo
          .min("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").between(5, 10)
          )
          .execute()
      ).toBe(5);
      expect(
        await repo
          .max("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").between(5, 10)
          )
          .execute()
      ).toBe(10);
      expect(
        await repo
          .distinct("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("bucket").eq("bucket-3")
          )
          .execute()
      ).toEqual(["bucket-3"]);
      const grouped = await repo
        .select()
        .where(
          Condition.attribute<AggregatePathsItem>("bucket").eq("bucket-1")
        )
        .groupBy("bucket")
        .execute();
      expect(Object.keys(grouped)).toEqual(["bucket-1"]);
      expect(grouped["bucket-1"]).toHaveLength(4);
      expect(
        await repo
          .count("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").gt(5)
          )
          .execute()
      ).toBe(14);
      expect(
        await repo
          .count("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").in([1, 3, 5])
          )
          .execute()
      ).toBe(3);
    });
  });

  describe("view/filter compilation paths", () => {
    it("uses a view without a document scan when the metadata condition is equivalent", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      const result = await repo
        .count("activeKey")
        .where(
          Condition.attribute<AggregatePathsItem>("status").eq("active")
        )
        .execute();

      expect(result).toBe(10);
      expect(rawSpy).not.toHaveBeenCalled();
      expect(viewSpy).toHaveBeenCalledWith(
        "agg_paths",
        "count_status_active",
        { reduce: true },
        expect.anything()
      );
    });

    it("uses a metadata condition subset plus view leading-key boundary", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      const result = await repo
        .count("conditionalCounter")
        .where(
          Condition.attribute<AggregatePathsItem>("status")
            .eq("active")
            .and(
              Condition.attribute<AggregatePathsItem>(
                "conditionalCounter"
              ).gte(10)
            )
        )
        .execute();

      expect(result).toBe(5);
      expect(rawSpy).not.toHaveBeenCalled();
      expect(viewSpy).toHaveBeenCalledWith(
        "agg_paths",
        "count_conditional_active",
        { reduce: true, startkey: 10 },
        expect.anything()
      );
    });

    it("compiles leading-key equality, single-item IN, and STARTS_WITH", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      expect(
        await repo
          .count("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("bucket").eq("bucket-2")
          )
          .execute()
      ).toBe(4);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "count_by_bucket",
        { reduce: true, key: "bucket-2" },
        expect.anything()
      );

      expect(
        await repo
          .count("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("bucket").in(["bucket-2"])
          )
          .execute()
      ).toBe(4);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "count_by_bucket",
        { reduce: true, key: "bucket-2" },
        expect.anything()
      );

      const range = prefixRange("bucket-1");
      expect(
        await repo
          .count("bucket")
          .where(
            Condition.attribute<AggregatePathsItem>("bucket").startsWith(
              "bucket-1"
            )
          )
          .execute()
      ).toBe(4);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "count_by_bucket",
        {
          reduce: true,
          startkey: range.start,
          endkey: range.end,
          inclusive_end: false,
        },
        expect.anything()
      );

      expect(rawSpy).not.toHaveBeenCalled();
    });

    it("compiles BETWEEN, <=, >=, single-item IN, and composite >", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      expect(
        await repo
          .sum("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").between(5, 10)
          )
          .execute()
      ).toBe(45);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "sum_by_counter",
        { reduce: true, startkey: 5, endkey: 10 },
        expect.anything()
      );

      expect(
        await repo
          .sum("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").lte(5)
          )
          .execute()
      ).toBe(15);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "sum_by_counter",
        { reduce: true, endkey: 5 },
        expect.anything()
      );

      expect(
        await repo
          .sum("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").gte(15)
          )
          .execute()
      ).toBe(85);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "sum_by_counter",
        { reduce: true, startkey: 15 },
        expect.anything()
      );

      expect(
        await repo
          .sum("counter")
          .where(
            Condition.attribute<AggregatePathsItem>("counter").in([5])
          )
          .execute()
      ).toBe(5);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "sum_by_counter",
        { reduce: true, key: 5 },
        expect.anything()
      );

      expect(
        await repo
          .count("compositeKey")
          .where(
            Condition.attribute<AggregatePathsItem>("compositeKey").gt(5)
          )
          .execute()
      ).toBe(14);
      expect(viewSpy).toHaveBeenLastCalledWith(
        "agg_paths",
        "count_composite",
        { reduce: true, startkey: [5, {}] },
        expect.anything()
      );

      expect(rawSpy).not.toHaveBeenCalled();
    });

    it("falls back to a paginated manual scan with a warning for uncompilable filters", async () => {
      for (const [query, expected] of [
        [
          repo
            .count("counter")
            .where(
              Condition.attribute<AggregatePathsItem>("counter").gt(5)
            ),
          14,
        ],
        [
          repo
            .count("counter")
            .where(
              Condition.attribute<AggregatePathsItem>("counter").in([1, 3, 5])
            ),
          3,
        ],
        [
          repo
            .count("bucket")
            .where(
              Condition.attribute<AggregatePathsItem>("bucket").regexp(
                "^bucket-[12]$"
              )
            ),
          8,
        ],
        [
          repo
            .count("bucket")
            .where(
              Condition.attribute<AggregatePathsItem>("bucket").dif("bucket-0")
            ),
          16,
        ],
        [
          repo
            .count("stricterKey")
            .where(
              Condition.attribute<AggregatePathsItem>("status").eq("active")
            ),
          10,
        ],
        [
          repo
            .count("rawConditionKey")
            .where(
              Condition.attribute<AggregatePathsItem>("status").eq("active")
            ),
          10,
        ],
      ] as Array<[any, number]>) {
        const rawSpy = jest.spyOn(adapter, "raw");
        const viewSpy = jest.spyOn(adapter, "view");
        expect(await query.execute()).toBe(expected);
        expect(viewSpy).not.toHaveBeenCalled();
        expect(rawSpy).toHaveBeenCalled();
        rawSpy.mockRestore();
        viewSpy.mockRestore();
      }
    });

    it("returns empty results with the correct shapes for contradictory filters", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      const bucketContradiction =
        Condition.attribute<AggregatePathsItem>("bucket")
          .between("z", "a");
      const counterContradiction =
        Condition.attribute<AggregatePathsItem>("counter").between(10, 1);

      expect(
        await repo.count("bucket").where(bucketContradiction).execute()
      ).toBe(0);
      expect(await repo.count().where(counterContradiction).execute()).toBe(0);
      expect(
        await repo
          .count("bucket")
          .distinct()
          .where(bucketContradiction)
          .execute()
      ).toBe(0);
      expect(
        await repo.sum("counter").where(counterContradiction).execute()
      ).toBe(0);
      expect(
        await repo.avg("counter").where(counterContradiction).execute()
      ).toBe(0);
      expect(
        await repo.min("counter").where(counterContradiction).execute()
      ).toBeNull();
      expect(
        await repo.max("counter").where(counterContradiction).execute()
      ).toBeNull();
      expect(
        await repo.distinct("bucket").where(bucketContradiction).execute()
      ).toEqual([]);
      const grouped = await repo
        .select()
        .where(bucketContradiction)
        .groupBy("bucket")
        .execute();
      expect(grouped).toEqual({});
      expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype);

      expect(rawSpy).not.toHaveBeenCalled();
      expect(viewSpy).not.toHaveBeenCalled();
    });
  });

  describe("safe grouping", () => {
    function expectSafeDangerousGroups(grouped: Record<string, any[]>) {
      expect(Object.getPrototypeOf(grouped)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(grouped, "__proto__")).toBe(
        true
      );
      expect(({} as any).polluted).toBeUndefined();
      expect(Object.prototype.constructor).toBe(Object);
      for (const key of DANGEROUS_KEYS) {
        expect(Object.prototype.hasOwnProperty.call(grouped, key)).toBe(true);
        expect(Array.isArray(grouped[key])).toBe(true);
        expect(grouped[key]).toHaveLength(5);
        expect(
          Object.getOwnPropertyDescriptor(grouped, key)
        ).toMatchObject({ enumerable: true, writable: true, configurable: true });
      }
      expect(Object.keys(grouped).sort()).toEqual([...DANGEROUS_KEYS].sort());
      const serialized = JSON.stringify(grouped);
      expect(serialized).toContain("__proto__");
      const parsed = JSON.parse(serialized);
      expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(
        true
      );
      expect(parsed["__proto__"]).toHaveLength(5);
    }

    it("keeps dangerous keys safe on the groupBy view path", async () => {
      const viewSpy = jest.spyOn(adapter, "view");
      const rawSpy = jest.spyOn(adapter, "raw");

      const grouped = await repo.select().groupBy("danger").execute();

      expect(viewSpy).toHaveBeenCalled();
      expect(rawSpy).not.toHaveBeenCalled();
      expectSafeDangerousGroups(grouped);
    });

    it("keeps dangerous keys safe on the manual grouping fallback path", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");

      const grouped = await repo.select().groupBy("plainBucket").execute();

      expect(rawSpy).toHaveBeenCalled();
      expect(viewSpy).not.toHaveBeenCalled();
      expectSafeDangerousGroups(grouped);
    });
  });

  describe("guard and configuration paths", () => {
    it("throws QueryError when manual fallback docs exceed aggregateMaxDocs", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const guarded = repo.override({ aggregateMaxDocs: 3 } as any);

      await expect(
        guarded
          .count("counter")
          .where(Condition.attribute<AggregatePathsItem>("counter").gt(5))
          .execute()
      ).rejects.toThrow(/aggregateMaxDocs guard of 3/);

      expect(rawSpy).toHaveBeenCalled();
      const firstQuery = rawSpy.mock.calls[0][0] as any;
      expect(firstQuery.limit).toBe(4);
    });

    it("throws before scanning when aggregateFallback is 'error'", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const viewSpy = jest.spyOn(adapter, "view");
      const guarded = repo.override({ aggregateFallback: "error" } as any);

      await expect(
        guarded
          .count("counter")
          .where(Condition.attribute<AggregatePathsItem>("counter").gt(5))
          .execute()
      ).rejects.toThrow(/aggregateFallback: "error"/);

      expect(rawSpy).not.toHaveBeenCalled();
      expect(viewSpy).not.toHaveBeenCalled();
    });

    it("pages manual fallback scans with aggregatePageSize across page boundaries", async () => {
      const rawSpy = jest.spyOn(adapter, "raw");
      const paged = repo.override({
        aggregatePageSize: 3,
        aggregateMaxDocs: 0,
      } as any);

      const result = await paged
        .sum("counter")
        .where(Condition.attribute<AggregatePathsItem>("counter").gt(0))
        .limit(500)
        .execute();

      expect(result).toBe(190);
      const queries = rawSpy.mock.calls.map(([query]) => query as any);
      expect(queries).toHaveLength(7);
      for (const query of queries) {
        expect(query.limit).toBe(3);
        expect(query.bookmark).not.toBe("nil");
      }
      for (let i = 1; i < queries.length; i += 1) {
        const progressed =
          typeof queries[i].skip === "number"
            ? queries[i].skip > 0
            : typeof queries[i].bookmark === "string" &&
              queries[i].bookmark.length > 0;
        expect(progressed).toBe(true);
      }
    });

    it("disables the manual guard for aggregateMaxDocs 0 and Infinity", async () => {
      for (const aggregateMaxDocs of [0, Infinity]) {
        const guarded = repo.override({ aggregateMaxDocs } as any);
        expect(
          await guarded
            .count("counter")
            .where(Condition.attribute<AggregatePathsItem>("counter").gt(5))
            .execute()
        ).toBe(14);
      }
    });

    it("caps reduce:false groupBy and returnDocs view rows with aggregateMaxDocs", async () => {
      const viewSpy = jest.spyOn(adapter, "view");
      const groupGuarded = repo.override({ aggregateMaxDocs: 2 } as any);

      await expect(
        groupGuarded.select().groupBy("bucket").execute()
      ).rejects.toThrow(
        /groupBy view returned more than the aggregateMaxDocs guard of 2/
      );
      const groupOptions = viewSpy.mock.calls[0][2] as any;
      expect(groupOptions.reduce).toBe(false);
      expect(groupOptions.limit).toBe(3);

      viewSpy.mockClear();
      const countGuarded = repo.override({ aggregateMaxDocs: 2 } as any);
      await expect(
        countGuarded.count("docCounter").execute()
      ).rejects.toThrow(
        /view returned more than the aggregateMaxDocs guard of 2 rows/
      );
      const countOptions = viewSpy.mock.calls[0][2] as any;
      expect(countOptions.reduce).toBe(false);
      expect(countOptions.limit).toBe(3);

      const disabled = repo.override({ aggregateMaxDocs: 0 } as any);
      const grouped = await disabled.select().groupBy("bucket").execute();
      expect(Object.keys(grouped)).toHaveLength(5);
    });
  });

  describe("groupBy view and fallback paths", () => {
    it("uses the @groupBy view and returns model instances grouped by attribute", async () => {
      const viewSpy = jest.spyOn(adapter, "view");
      const rawSpy = jest.spyOn(adapter, "raw");

      const grouped = await repo.select().groupBy("bucket").execute();

      expect(rawSpy).not.toHaveBeenCalled();
      expect(viewSpy).toHaveBeenCalledWith(
        "agg_paths",
        "group_by_bucket",
        { reduce: false, limit: 50001 },
        expect.anything()
      );
      expect(Object.keys(grouped).sort()).toEqual([
        "bucket-0",
        "bucket-1",
        "bucket-2",
        "bucket-3",
        "bucket-4",
      ]);
      for (const key of Object.keys(grouped)) {
        expect(grouped[key]).toHaveLength(4);
        grouped[key].forEach((item: any) => {
          expect(item).toBeInstanceOf(AggregatePathsItem);
          expect(item.bucket).toBe(key);
        });
      }
    });

    it("falls back to manual grouping for missing metadata, custom map/value, returnDocs:false, and uncompilable filters", async () => {
      const cases: Array<[string, any, number, Record<string, number>?]> = [
        ["plainBucket", repo.select().groupBy("plainBucket"), 20],
        ["customMapBucket", repo.select().groupBy("customMapBucket"), 20],
        ["noDocsBucket", repo.select().groupBy("noDocsBucket"), 20],
        ["customValueBucket", repo.select().groupBy("customValueBucket"), 20],
        [
          "bucket",
          repo
            .select()
            .where(Condition.attribute<AggregatePathsItem>("counter").gt(5))
            .groupBy("bucket"),
          14,
        ],
      ];

      for (const [attribute, query, total] of cases) {
        const rawSpy = jest.spyOn(adapter, "raw");
        const viewSpy = jest.spyOn(adapter, "view");

        const grouped = await query.execute();

        expect(rawSpy).toHaveBeenCalled();
        expect(viewSpy).not.toHaveBeenCalled();
        const keys = Object.keys(grouped);
        if (attribute === "plainBucket") {
          expect(keys.sort()).toEqual([...DANGEROUS_KEYS].sort());
        } else {
          expect(keys.sort()).toEqual([
            "bucket-0",
            "bucket-1",
            "bucket-2",
            "bucket-3",
            "bucket-4",
          ]);
        }
        let countTotal = 0;
        for (const key of keys) {
          countTotal += grouped[key].length;
          grouped[key].forEach((item: any) =>
            expect(item).toBeInstanceOf(AggregatePathsItem)
          );
        }
        expect(countTotal).toBe(total);
        if (attribute === "bucket") {
          for (const key of keys) {
            grouped[key].forEach((item: any) =>
              expect(item.counter).toBeGreaterThan(5)
            );
          }
        }
        rawSpy.mockRestore();
        viewSpy.mockRestore();
      }
    });
  });
});
