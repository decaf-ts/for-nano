import { it } from "@decaf-ts/for-testing";
import {
  AbsMigration,
  migration,
  MigrationService,
} from "@decaf-ts/core/migrations";
import { NanoAdapter } from "../../src";
import {
  cleanupNanoTestResources,
  createNanoTestResources,
} from "../helpers/nano";

const TEST_FLAVOUR = "nano-live-migration-add-property";
const TABLE = "for_nano_migration_products";
const DOC_ID = `${TABLE}__p-1`;
const MAX_CONSISTENCY_ATTEMPTS = 20;

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function retryDelay(attempt: number) {
  return Math.min(50 * (attempt + 1), 500);
}

async function updateMatchingDocs(
  qr: any,
  transform: (doc: any) => any
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_CONSISTENCY_ATTEMPTS; attempt++) {
    const all = await qr.list({ include_docs: true });
    const docs = (all.rows || [])
      .map((row: any) => row.doc)
      .filter((doc: any) => doc && typeof doc._id === "string")
      .filter((doc: any) => doc._id.startsWith(`${TABLE}__`))
      .map((doc: any) => transform({ ...doc }));

    if (docs.length) {
      const results = await qr.bulk({ docs });
      const failed = (results || []).filter((entry: any) => entry?.error);
      if (!failed.length) return;
      lastError = new Error(
        `CouchDB bulk update did not converge: ${JSON.stringify(failed)}`
      );
    } else {
      lastError = new Error("No documents visible for migration update");
    }
    await delay(retryDelay(attempt));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Migration update did not converge");
}

async function readMigratedDoc(qr: any): Promise<any> {
  let document: any;
  for (let attempt = 0; attempt < MAX_CONSISTENCY_ATTEMPTS; attempt++) {
    document = await qr.get(DOC_ID);
    if (document?.category === "dairy" && document?.legacy === undefined)
      return document;
    await delay(retryDelay(attempt));
  }
  return document;
}

@migration("1.1.0-for-nano-live-add-category", "1.1.0", TEST_FLAVOUR)
class AddCategoryMigration extends AbsMigration<any> {
  protected getQueryRunner(conn: any): any {
    return conn;
  }

  async up(): Promise<void> {
    return;
  }

  async down(): Promise<void> {
    return;
  }

  async migrate(qr: any): Promise<void> {
    await updateMatchingDocs(qr, (doc) => ({
      ...doc,
      category: doc.category || "dairy",
    }));
  }
}

@migration("2.0.0-for-nano-live-remove-legacy", "2.0.0", TEST_FLAVOUR)
class RemoveLegacyMigration extends AbsMigration<any> {
  protected getQueryRunner(conn: any): any {
    return conn;
  }

  async up(): Promise<void> {
    return;
  }

  async down(): Promise<void> {
    return;
  }

  async migrate(qr: any): Promise<void> {
    await updateMatchingDocs(qr, (doc) => {
      const clone = { ...doc };
      delete clone.legacy;
      return clone;
    });
  }
}

void AddCategoryMigration;
void RemoveLegacyMigration;

describe("for-nano migration property add/delete flow", () => {
  it("applies property additions/removals against a live CouchDB instance", async () => {
    const resources = await createNanoTestResources(
      "for_nano_migration_add_prop"
    );
    const adapter = new NanoAdapter(
      {
        couchUser: resources.user,
        couchPassword: resources.password,
        host: resources.host,
        dbName: resources.dbName,
        protocol: resources.protocol,
      },
      TEST_FLAVOUR
    );

    const versions: Record<string, string> = {
      [TEST_FLAVOUR]: "1.0.0",
    };

    try {
      await adapter.initialize();
      await adapter.client.bulk({
        docs: [
          {
            _id: DOC_ID,
            id: "p-1",
            name: "milk",
            legacy: "yes",
          },
        ],
      });

      await MigrationService.migrateAdapters([adapter as any], {
        toVersion: "2.0.0",
        handlers: {
          [TEST_FLAVOUR]: {
            retrieveLastVersion: async () => versions[TEST_FLAVOUR],
            setCurrentVersion: async (version) => {
              versions[TEST_FLAVOUR] = version;
            },
          },
        },
      } as any);

      const migrated = await readMigratedDoc(adapter.client);

      expect((migrated as any).category).toBe("dairy");
      expect((migrated as any).legacy).toBeUndefined();
      expect(versions[TEST_FLAVOUR]).toBe("2.0.0");
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupNanoTestResources(resources);
    }
  });
});
