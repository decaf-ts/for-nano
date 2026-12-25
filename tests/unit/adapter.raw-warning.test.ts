import { NanoAdapter } from "../../src/adapter";

const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function buildAdapter(client: Record<string, any>, warn = jest.fn()) {
  const adapter = new NanoAdapter(
    {
      protocol: "http",
      couchUser: "u",
      couchPassword: "p",
      host: "h",
      dbName: unique("nano-warning-db"),
    } as any,
    unique("nano-warning-alias")
  );
  (adapter as any)._client = client;
  (adapter as any).logCtx = jest.fn(() => ({
    log: { warn },
    ctxArgs: [],
  }));
  return { adapter, warn };
}

describe("NanoAdapter raw() warning redaction and dedup", () => {
  it("logs a redacted selector shape plus query context without raw literals", async () => {
    const sensitiveEmail = "alice@example.com";
    const sensitiveToken = "tok-super-secret-999";
    const sensitivePattern = "^bob-secret-.*$";
    const sensitiveNumber = 987654321;
    const sensitiveDate = new Date("2024-01-02T03:04:05.000Z");
    const sensitiveRegexObject = /secret-regex-object/i;
    const find = jest.fn().mockResolvedValue({
      docs: [{ _id: "doc-1", email: sensitiveEmail }],
      warning: "No matching index found",
    });
    const { adapter, warn } = buildAdapter({ find });

    const query: any = {
      selector: {
        email: { $eq: sensitiveEmail },
        token: { $eq: sensitiveToken },
        pattern: { $regex: sensitivePattern },
        amount: { $gt: sensitiveNumber },
        createdAt: { $gte: sensitiveDate },
        active: true,
        marker: sensitiveRegexObject,
      },
      fields: ["email", "token"],
      sort: [{ createdAt: "desc" }],
      use_index: "custom-index",
      limit: 25,
      skip: 5,
    };

    const docs = await adapter.raw<any>(query, true);

    expect(docs).toEqual([{ _id: "doc-1", email: sensitiveEmail }]);
    expect(find).toHaveBeenCalledWith(query);
    expect(warn).toHaveBeenCalledTimes(1);

    const logged = String(warn.mock.calls[0][0]);
    expect(logged).toContain("No matching index found");
    expect(logged).toContain('"email"');
    expect(logged).toContain('"$eq": "<string>"');
    expect(logged).toContain('"$regex": "<string>"');
    expect(logged).toContain('"$gt": "<number>"');
    expect(logged).toContain('"$gte": "<date>"');
    expect(logged).toContain('"active": "<boolean>"');
    expect(logged).toContain("<regexp>");
    expect(logged).toContain('"limit": 25');
    expect(logged).toContain('"skip": 5');
    expect(logged).toContain('"fields"');
    expect(logged).toContain('"sort"');
    expect(logged).toContain('"use_index": "custom-index"');
    expect(logged).toContain("Declare a matching @index");

    expect(logged).not.toContain(sensitiveEmail);
    expect(logged).not.toContain(sensitiveToken);
    expect(logged).not.toContain(sensitivePattern);
    expect(logged).not.toContain(String(sensitiveNumber));
    expect(logged).not.toContain(sensitiveDate.toISOString());
    expect(logged).not.toContain("secret-regex-object");
  });

  it("returns the full response when docsOnly is false even with a warning", async () => {
    const find = jest.fn().mockResolvedValue({
      docs: [{ _id: "doc-1" }],
      warning: "No matching index found",
    });
    const { adapter, warn } = buildAdapter({ find });

    const response = await adapter.raw<any>(
      { selector: { email: { $eq: "alice@example.com" } } } as any,
      false
    );

    expect(response.docs).toEqual([{ _id: "doc-1" }]);
    expect(response.warning).toBe("No matching index found");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("dedupes warnings by redacted shape across different literals and logs changed shapes again", async () => {
    const find = jest.fn().mockResolvedValue({
      docs: [],
      warning: "No matching index found",
    });
    const { adapter, warn } = buildAdapter({ find });

    const queryA = {
      selector: { status: { $eq: "pending" } },
    } as any;
    const queryB = {
      selector: { status: { $eq: "archived" } },
    } as any;
    const queryDifferentField = {
      selector: { topic: { $eq: "pending" } },
    } as any;
    const queryDifferentOperator = {
      selector: { status: { $ne: "pending" } },
    } as any;

    await adapter.raw(queryA, true);
    await adapter.raw(queryB, true);
    expect(find).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain("pending");

    await adapter.raw(queryDifferentField, true);
    expect(warn).toHaveBeenCalledTimes(2);

    await adapter.raw(queryDifferentOperator, true);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("returns docs and does not throw for circular or BigInt-bearing selectors", async () => {
    const find = jest.fn().mockResolvedValue({
      docs: [{ _id: "doc-1" }],
      warning: "No matching index found",
    });
    const { adapter, warn } = buildAdapter({ find });

    const circular: Record<string, unknown> = {
      email: { $eq: "alice@example.com" },
    };
    circular.self = circular;

    const docs = await adapter.raw<any>({ selector: circular } as any, true);
    expect(docs).toEqual([{ _id: "doc-1" }]);
    expect(warn).toHaveBeenCalledTimes(1);
    const circularLog = String(warn.mock.calls[0][0]);
    expect(circularLog).toContain("<circular>");
    expect(circularLog).not.toContain("alice@example.com");

    warn.mockClear();
    const bigintQuery: any = {
      selector: {
        amount: { $gt: 9007199254740993n },
        label: { $eq: "secret-label-value" },
      },
      limit: 5,
    };
    const bigintDocs = await adapter.raw<any>(bigintQuery, true);
    expect(bigintDocs).toEqual([{ _id: "doc-1" }]);
    expect(warn).toHaveBeenCalledTimes(1);
    const bigintLog = String(warn.mock.calls[0][0]);
    expect(bigintLog).toContain("<bigint>");
    expect(bigintLog).toContain("<string>");
    expect(bigintLog).not.toContain("9007199254740993");
    expect(bigintLog).not.toContain("secret-label-value");
  });

  it("bounds the per-adapter dedup set at 1000 keys", async () => {
    const find = jest.fn().mockResolvedValue({
      docs: [],
      warning: "No matching index found",
    });
    const { adapter, warn } = buildAdapter({ find });

    for (let i = 0; i < 1001; i += 1) {
      await adapter.raw(
        { selector: { [`boundedField${i}`]: { $eq: `value-${i}` } } } as any,
        true
      );
    }

    expect(warn).toHaveBeenCalledTimes(1001);
    const dedupSet = (adapter as any)._loggedWarnings;
    expect(dedupSet).toBeDefined();
    expect(dedupSet.size).toBe(1000);

    warn.mockClear();
    await adapter.raw(
      { selector: { boundedField0: { $eq: "value-0" } } } as any,
      true
    );
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockClear();
    await adapter.raw(
      { selector: { boundedField1000: { $eq: "value-1000" } } } as any,
      true
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
