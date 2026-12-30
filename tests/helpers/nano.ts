import { ConflictError, NotFoundError } from "@decaf-ts/db-decorators";
import { NanoAdapter } from "../../src";

const adminUser = process.env.NANO_ADMIN_USER || "couchdb.admin";
const adminPassword = process.env.NANO_ADMIN_PASSWORD || "couchdb.admin";
const dbHost = process.env.NANO_HOST || "localhost:10010";
const dbProtocol = (process.env.NANO_PROTOCOL as "http" | "https") || "http";
const cleanupDelayMs = Number(process.env.NANO_CLEANUP_DELAY_MS || "250");
const maxConsistencyAttempts = 20;

function waitForCleanup(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function consistencyDelay(attempt: number) {
  return Math.min(50 * (attempt + 1), 500);
}

export async function updateNanoMatchingDocs(
  qr: any,
  idPrefix: string,
  transform: (doc: any) => any
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxConsistencyAttempts; attempt++) {
    const all = await qr.list({ include_docs: true });
    const docs = (all.rows || [])
      .map((row: any) => row.doc)
      .filter((doc: any) => doc && typeof doc._id === "string")
      .filter((doc: any) => doc._id.startsWith(idPrefix))
      .map((doc: any) => transform({ ...doc }));

    if (docs.length) {
      const results = await qr.bulk({ docs });
      const failed = (results || []).filter((entry: any) => entry?.error);
      if (!failed.length) return;
      lastError = new Error(
        `CouchDB bulk update did not converge: ${JSON.stringify(failed)}`
      );
    } else {
      lastError = new Error(
        `No documents with prefix "${idPrefix}" visible for migration update`
      );
    }
    await waitForCleanup(consistencyDelay(attempt));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Migration update did not converge");
}

export async function readNanoDocumentWhen(
  qr: any,
  id: string,
  predicate: (doc: any) => boolean
): Promise<any> {
  let document: any;
  for (let attempt = 0; attempt < maxConsistencyAttempts; attempt++) {
    document = await qr.get(id);
    if (predicate(document)) return document;
    await waitForCleanup(consistencyDelay(attempt));
  }
  return document;
}

function randomSuffix() {
  return `${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export async function createNanoTestResources(prefix: string) {
  const suffix = randomSuffix();
  const dbName = `${prefix}_${suffix}`;
  const user = `${prefix}_user_${suffix}`;
  const password = `${user}_pw`;
  const connection = NanoAdapter.connect(
    adminUser,
    adminPassword,
    dbHost,
    dbProtocol
  );
  await NanoAdapter.createDatabase(connection, dbName).catch((e: any) => {
    if (!(e instanceof ConflictError)) throw e;
  });
  await NanoAdapter.createUser(connection, dbName, user, password).catch(
    (e: any) => {
      if (!(e instanceof ConflictError)) throw e;
    }
  );
  return { connection, dbName, user, password, host: dbHost, protocol: dbProtocol };
}

export async function cleanupNanoTestResources(
  resources: Awaited<ReturnType<typeof createNanoTestResources>>
) {
  const { connection, dbName, user } = resources;
  try {
    await NanoAdapter.deleteDatabase(connection, dbName);
  } catch (e: any) {
    if (!(e instanceof NotFoundError)) throw e;
  }
  await waitForCleanup(cleanupDelayMs);
  try {
    await NanoAdapter.deleteUser(connection, dbName, user);
  } catch (e: any) {
    if (!(e instanceof NotFoundError)) throw e;
  } finally {
    NanoAdapter.closeConnection(connection);
  }
}
