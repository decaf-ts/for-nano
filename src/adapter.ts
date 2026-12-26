import {
  InternalError,
  onCreate,
  onCreateUpdate,
  OperationKeys,
  PrimaryKeyType,
} from "@decaf-ts/db-decorators";
import {
  BoundedWarningDedupSet,
  CouchDBAdapter,
  CouchDBKeys,
  CreateIndexRequest,
  MAX_WARNING_DEDUP_KEYS,
  buildRedactedMangoWarningDetails,
  generateIndexes,
  generateViews,
  MangoQuery,
  MangoResponse,
  ViewResponse,
  safeJsonStringify,
  wrapDocumentScope,
} from "@decaf-ts/for-couchdb";
import Nano, {
  DocumentBulkResponse,
  DocumentInsertResponse,
  DocumentScope,
  MaybeDocument,
  ServerScope,
} from "nano";
import { Model } from "@decaf-ts/decorator-validation";
import { NanoConfig, NanoFlags } from "./types";
import {
  Adapter,
  Context,
  ContextOf,
  ContextualArgs,
  MaybeContextualArg,
  PersistenceKeys,
  RelationsMetadata,
  Repository,
  UnsupportedError,
  tableName as modelTableName,
} from "@decaf-ts/core";
import { NanoFlavour } from "./constants";
import { NanoRepository } from "./NanoRepository";
import { NanoDispatch } from "./NanoDispatch";
import { Constructor, Decoration, propMetadata } from "@decaf-ts/decoration";

/**
 * @description Sets the creator or updater field in a model based on the user in the context
 * @summary Callback function used in decorators to automatically set the created_by or updated_by fields
 * with the username from the context when a document is created or updated
 * @template M - Type extending Model
 * @template R - Type extending NanoRepository<M>
 * @template V - Type extending RelationsMetadata
 * @param {R} this - The repository instance
 * @param {Context<NanoFlags>} context - The operation context containing user information
 * @param {V} data - The relation metadata
 * @param key - The property key to set with the username
 * @param {M} model - The model instance being created or updated
 * @return {Promise<void>} A promise that resolves when the operation is complete
 * @function createdByOnNanoCreateUpdate
 * @memberOf module:for-nano
 * @mermaid
 * sequenceDiagram
 *   participant F as createdByOnNanoCreateUpdate
 *   participant C as Context
 *   participant M as Model
 *   F->>C: get("user")
 *   C-->>F: user object
 *   F->>M: set key to user.name
 *   Note over F: If no user in context
 *   F-->>F: throw UnsupportedError
 */
export async function createdByOnNanoCreateUpdate<
  M extends Model,
  R extends NanoRepository<M>,
  V extends RelationsMetadata,
>(
  this: R,
  context: ContextOf<R>,
  data: V,
  key: keyof M,
  model: M
): Promise<void> {
  try {
    const user = context.get("user");
    model[key] = (user.name || user) as M[typeof key];
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (e: unknown) {
    throw new UnsupportedError(
      "No User found in context. Please provide a user in the context"
    );
  }
}

/**
 * @description Adapter for interacting with Nano databases
 * @summary Provides a standardized interface for performing CRUD operations on Nano databases,
 * extending the CouchDB adapter with Nano-specific functionality. This adapter handles document
 * creation, reading, updating, and deletion, as well as bulk operations and index management.
 * @template DocumentScope - The Nano document scope type
 * @template NanoFlags - Configuration flags for Nano operations
 * @template Context - Context type for operations
 * @param {DocumentScope<any>} scope - The Nano document scope to use for database operations
 * @param {string} [alias] - Optional alias for the adapter
 * @class NanoAdapter
 * @example
 * ```typescript
 * // Connect to a Nano database
 * const server = NanoAdapter.connect('admin', 'password', 'localhost:5984');
 * const db = server.db.use('my_database');
 *
 * // Create an adapter instance
 * const adapter = new NanoAdapter(db);
 *
 * // Use the adapter for database operations
 * const document = await adapter.read('users', '123');
 * ```
 * @mermaid
 * classDiagram
 *   class CouchDBAdapter {
 *     +flags()
 *     +Dispatch()
 *     +index()
 *     +create()
 *     +read()
 *     +update()
 *     +delete()
 *   }
 *   class NanoAdapter {
 *     +flags()
 *     +Dispatch()
 *     +index()
 *     +create()
 *     +createAll()
 *     +read()
 *     +readAll()
 *     +update()
 *     +updateAll()
 *     +delete()
 *     +deleteAll()
 *     +raw()
 *     +static connect()
 *     +static createDatabase()
 *     +static deleteDatabase()
 *     +static createUser()
 *     +static deleteUser()
 *     +static decoration()
 *   }
 *   CouchDBAdapter <|-- NanoAdapter
 */
export class NanoAdapter extends CouchDBAdapter<
  NanoConfig,
  DocumentScope<any>,
  Context<NanoFlags>
> {
  private readonly _loggedWarnings = new BoundedWarningDedupSet(
    MAX_WARNING_DEDUP_KEYS
  );

  constructor(scope: NanoConfig, alias?: string) {
    super(scope, NanoFlavour, alias);
  }

  /**
   * @description Shuts down the adapter instance
   * @summary Cleans up internal resources and clears the cached Nano client instance
   * @return {Promise<void>} A promise that resolves when shutdown completes
   */
  override async shutdown(
    ...args: MaybeContextualArg<Context<NanoFlags>>
  ): Promise<void> {
    const { ctxArgs } = (
      await this.logCtx(args, PersistenceKeys.SHUTDOWN, true)
    ).for(this.shutdown);
    await super.shutdown(...ctxArgs);
    if (this._client) {
      NanoAdapter.closeConnection(
        (this._client as any)[CouchDBKeys.NATIVE] as ServerScope | undefined
      );
      this._client = undefined;
    }
  }

  /**
   * @description Lazily creates and returns the Nano DocumentScope client
   * @summary Uses the adapter configuration to establish a connection and wrap a database scope with credentials
   * @return {DocumentScope<any>} The ready-to-use Nano DocumentScope for the configured database
   */
  protected getClient() {
    const { couchUser, couchPassword, host, dbName, protocol } = this.config;
    const con = NanoAdapter.connect(couchUser, couchPassword, host, protocol);
    return wrapDocumentScope(con, dbName, couchUser, couchPassword);
  }

  /**
   * @description Generates flags for database operations
   * @summary Creates a set of flags for a specific operation, including user information
   * @template M - Type extending Model
   * @param {OperationKeys} operation - The operation being performed (create, read, update, delete)
   * @param {Constructor<M>} model - The model constructor
   * @param {Partial<NanoFlags>} flags - Partial flags to be merged
   * @return {Promise<NanoFlags>} Complete flags for the operation
   */
  protected override async flags<M extends Model>(
    operation: OperationKeys,
    model: Constructor<M>,
    flags: Partial<NanoFlags>,
    ...args: any[]
  ): Promise<NanoFlags> {
    return super.flags(
      operation,
      model,
      Object.assign(
        {
          user: {
            name: flags.user?.name || this.config.couchUser,
          },
        },
        flags,
        ...args
      )
    );
  }

  /**
   * @description Creates a new NanoDispatch instance
   * @summary Returns a dispatcher for handling Nano-specific operations
   * @return {NanoDispatch} A new NanoDispatch instance
   */
  protected override Dispatch(): NanoDispatch {
    return new NanoDispatch();
  }

  override repository<
    R extends Repository<
      any,
      Adapter<NanoConfig, DocumentScope<any>, MangoQuery, Context<NanoFlags>>
    >,
  >(): Constructor<R> {
    return NanoRepository as unknown as Constructor<R>;
  }

  /**
   * @description Creates database indexes for models
   * @summary Generates indexes and views for the provided models and creates them in the Nano database. Duplicate generated fields are rejected by `generateIndexes` before any remote call. Existing indexes (a `result === "existing"` response, HTTP 409, or a conflict/exists error message) are skipped with a debug log instead of throwing `ConflictError`; other index and view failures are logged per declaration and the loop continues with the remaining declarations so one failure does not abort index setup.
   * @template M - Type extending Model
   * @param {...Constructor<M>} models - Model constructors to create indexes for
   * @returns {Promise<void>} A promise that resolves after all index and view declarations have been attempted
   * @throws {IndexError} When `generateIndexes` finds duplicate fields in a generated index
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as NanoAdapter
   *   participant DB as Nano Database
   *
   *   Caller->>Adapter: index(models)
   *   activate Adapter
   *   Adapter->>Adapter: generateIndexes(models)
   *   loop Each generated index
   *     Adapter->>DB: createIndex(index)
   *     activate DB
   *     alt created
   *       DB-->>Adapter: response
   *     else already exists
   *       DB-->>Adapter: result "existing" or 409/conflict
   *       Adapter->>Adapter: log debug and skip
   *     else other failure
   *       DB-->>Adapter: error
   *       Adapter->>Adapter: log error and continue
   *     end
   *     deactivate DB
   *   end
   *   Adapter->>Adapter: generateViews(models)
   *   loop Each generated view
   *     Adapter->>DB: insert(view)
   *     activate DB
   *     alt created
   *       DB-->>Adapter: response
   *     else conflict
   *       DB-->>Adapter: existing design document
   *       Adapter->>Adapter: update existing view with its _rev
   *       Adapter->>DB: insert(view with _rev)
   *       DB-->>Adapter: response or logged error
   *     else other failure
   *       DB-->>Adapter: error
   *       Adapter->>Adapter: log error and continue
   *     end
   *     deactivate DB
   *   end
   *   Adapter-->>Caller: resolved after all attempts
   *   deactivate Adapter
   */
  protected override async index<M extends Model>(
    ...models: Constructor<M>[]
  ): Promise<void> {
    const log = this.log.for(this.index);
    const indexes: CreateIndexRequest[] = generateIndexes(models);
    for (const index of indexes) {
      const name = index.name ?? index.ddoc ?? "index";
      try {
        const res = await this.client.createIndex(index);
        const result = (res as any)?.result;
        if (result === "existing") {
          log.debug(`Index ${name} already exists; skipping`);
        }
      } catch (e: any) {
        const code = e?.statusCode ?? e?.status;
        const message = String(e?.error ?? e?.message ?? "");
        const normalized = message.toLowerCase();
        if (
          code === 409 ||
          normalized.includes("exist") ||
          normalized.includes("conflict")
        ) {
          log.debug(`Index ${name} already exists; skipping`);
          continue;
        }
        log.error(`Failed to create index ${name}: ${message || e}`);
      }
    }

    const views = generateViews(models);
    for (const view of views) {
      try {
        await this.client.insert(view as any);
      } catch (e: any) {
        if (e?.statusCode === 409 || e?.error === "conflict") {
          try {
            const existing = await this.client.get(view._id);
            await this.client.insert({
              ...view,
              _rev: existing._rev,
            } as any);
          } catch (updateError: any) {
            log.error(
              `Failed to update view ${view._id}: ${updateError?.message ?? updateError}`
            );
          }
        } else {
          log.error(`Failed to create view ${view._id}: ${e?.message ?? e}`);
        }
      }
    }
  }

  /**
   * @description Creates a new document in the database
   * @summary Inserts a new document into the Nano database with the provided data
   * @param {string} tableName - The name of the table/collection
   * @param {string | number} id - The document identifier
   * @param {Record<string, any>} model - The document data to insert
   * @return {Promise<Record<string, any>>} A promise that resolves to the created document with metadata
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Database
   *   A->>DB: insert(model)
   *   alt Success
   *     DB-->>A: response with ok=true
   *     A->>A: assignMetadata(model, response.rev)
   *     A-->>A: return document with metadata
   *   else Error
   *     DB-->>A: error
   *     A-->>A: throw parseError(e)
   *   else Not OK
   *     DB-->>A: response with ok=false
   *     A-->>A: throw InternalError
   *   end
   */
  override async create<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>> {
    return this.persistDocument(
      "insert",
      tableName,
      id,
      model,
      () => this.client.insert(model),
      `${tableName}`
    );
  }

  /**
   * @description Creates multiple documents in the database
   * @summary Inserts multiple documents into the Nano database in a single bulk operation
   * @param {string} tableName - The name of the table/collection
   * @param {string[] | number[]} ids - Array of document identifiers
   * @param models - Array of document data to insert
   * @return A promise that resolves to an array of created documents with metadata
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Database
   *   A->>DB: bulk({docs: models})
   *   alt Success
   *     DB-->>A: response array
   *     A->>A: Check if all responses have no errors
   *     alt All OK
   *       A->>A: assignMultipleMetadata(models, revs)
   *       A-->>A: return documents with metadata
   *     else Some errors
   *       A->>A: Collect error messages
   *       A-->>A: throw InternalError with collected messages
   *     end
   *   else Error
   *     DB-->>A: error
   *     A-->>A: throw parseError(e)
   *   end
   */
  override async createAll<M extends Model>(
    tableName: Constructor<M>,
    ids: PrimaryKeyType[],
    models: Record<string, any>[],
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>[]> {
    return this.bulkPersistDocuments(models, () =>
      this.client.bulk({ docs: models })
    );
  }

  /**
   * @description Retrieves a document from the database
   * @summary Fetches a single document from the Nano database by its ID
   * @param {string} tableName - The name of the table/collection
   * @param {string | number} id - The document identifier
   * @return {Promise<Record<string, any>>} A promise that resolves to the retrieved document with metadata
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Database
   *   A->>A: generateId(tableName, id)
   *   A->>DB: get(_id)
   *   alt Success
   *     DB-->>A: record
   *     A->>A: assignMetadata(record, record._rev)
   *     A-->>A: return document with metadata
   *   else Error
   *     DB-->>A: error
   *     A-->>A: throw parseError(e)
   *   end
   */
  override async read<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>> {
    return this.readDocument(tableName, id, (_id) => this.client.get(_id));
  }

  /**
   * @description Retrieves multiple documents from the database
   * @summary Fetches multiple documents from the Nano database by their IDs in a single operation
   * @param {string} tableName - The name of the table/collection
   * @param {Array<string | number | bigint>} ids - Array of document identifiers
   * @return A promise that resolves to an array of retrieved documents with metadata
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Database
   *   A->>A: Map ids to generateId(tableName, id)
   *   A->>DB: fetch({keys: mappedIds}, {})
   *   DB-->>A: results
   *   A->>A: Process each result row
   *   loop For each row
   *     alt Row has error
   *       A-->>A: throw InternalError
   *     else Row has document
   *       A->>A: assignMetadata(doc, doc._rev)
   *     else No document
   *       A-->>A: throw InternalError
   *     end
   *   end
   *   A-->>A: return documents with metadata
   */
  override async readAll<M extends Model>(
    tableName: Constructor<M>,
    ids: (string | number | bigint)[],
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>[]> {
    const table = modelTableName(tableName);
    const results = await this.client.fetch(
      { keys: ids.map((id) => this.generateId(table, id as any)) },
      {}
    );
    return results.rows.map((r) => {
      if ((r as any).error) throw new InternalError((r as any).error);
      if ((r as any).doc) {
        const res = Object.assign({}, (r as any).doc);
        return this.assignMetadata(res, (r as any).doc[CouchDBKeys.REV]);
      }
      throw new InternalError("Should be impossible");
    });
  }

  /**
   * @description Updates a document in the database
   * @summary Updates an existing document in the Nano database with the provided data. When the operation context
   * carries a `CONDITIONAL_UPDATE_GUARD` and a global `fetch` is available, the method takes the guarded
   * remote-HTTP strict conditional update path: it builds a Basic-auth database URL from the adapter configuration
   * and delegates to `strictConditionalUpdate`, so the write uses a cluster quorum and a `202` response is confirmed
   * by reading the stored `_rev` back. Without a guard, or when the remote HTTP transport is unavailable (local
   * transports), it falls back to `client.insert(model)`. Both paths assign the returned revision to the model
   * metadata.
   * @template M - The model type being updated
   * @param {string} tableName - The name of the table/collection
   * @param {string | number} id - The document identifier
   * @param {Record<string, any>} model - The updated document data
   * @return {Promise<Record<string, any>>} A promise that resolves to the updated document with metadata
   * @throws {ConflictError} If the guarded strict conditional update is rejected or superseded
   * @throws {NotFoundError} If the guarded strict conditional update returns `404`
   * @throws {InternalError} If the fallback `insert` response is not OK
   * @mermaid
   * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
   * sequenceDiagram
   *   autonumber
   *   participant Caller
   *   participant Adapter as NanoAdapter
   *   participant Transport as Remote HTTP
   *   participant DB as Nano Database
   *
   *   Caller->>Adapter: update(tableName, id, model, ...args)
   *   activate Adapter
   *   Adapter->>Adapter: guard = conditionalUpdateGuard(...args)
   *   alt guard present and global fetch available
   *     Adapter->>Adapter: build Basic-auth database URL
   *     Adapter->>Transport: strictConditionalUpdate(path, init)
   *     activate Transport
   *     Transport-->>Adapter: {rev} or throws ConflictError / NotFoundError / InternalError
   *     deactivate Transport
   *     Adapter->>Adapter: assignMetadata(model, rev)
   *   else no guard or local transport
   *     Adapter->>DB: client.insert(model)
   *     activate DB
   *     alt insert succeeds
   *       DB-->>Adapter: response with ok=true
   *       deactivate DB
   *       Adapter->>Adapter: assignMetadata(model, response.rev)
   *     else insert throws
   *       DB-->>Adapter: error
   *       deactivate DB
   *       Adapter-->>Caller: throw parseError(e)
   *     else response not OK
   *       DB-->>Adapter: response with ok=false
   *       deactivate DB
   *       Adapter-->>Caller: throw InternalError
   *     end
   *   end
   *   Adapter-->>Caller: updated document with metadata
   *   deactivate Adapter
   */
  override async update<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    model: Record<string, any>,
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>> {
    const guard = this.conditionalUpdateGuard(...args);
    const nativeFetch = (globalThis as any).fetch;
    if (guard && typeof nativeFetch === "function") {
      const { couchUser, couchPassword, host, dbName, protocol } = this.config;
      const credentials = `${couchUser}:${couchPassword}`;
      const BufferCtor = (globalThis as any).Buffer;
      const encoded = BufferCtor
        ? BufferCtor.from(credentials).toString("base64")
        : (globalThis as any).btoa(credentials);
      const base = `${protocol}://${host.replace(/\/$/, "")}/${encodeURIComponent(dbName)}/`;
      const body = await this.strictConditionalUpdate(
        model[CouchDBKeys.ID] as string,
        model,
        (path, init) =>
          nativeFetch(`${base}${path}`, {
            ...init,
            headers: {
              ...init.headers,
              Authorization: `Basic ${encoded}`,
            },
          })
      );
      return this.assignMetadata(model, body.rev);
    }
    return this.persistDocument(
      "update",
      tableName,
      id,
      model,
      () => this.client.insert(model),
      `${tableName}`
    );
  }

  /**
   * @description Updates multiple documents in the database
   * @summary Performs a bulk update operation on the Nano database for the provided documents
   * @param {string} tableName - The name of the table/collection
   * @param {Array<string|number>} ids - Array of document identifiers
   * @param {Promise<Array<Record<string, any>>>} models - Array of updated document data
   * @return {Promise<Promise<Array<Record<string, any>>>>} A promise that resolves to the updated documents with metadata
   */
  override async updateAll<M extends Model>(
    tableName: Constructor<M>,
    ids: PrimaryKeyType[],
    models: Record<string, any>[],
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>[]> {
    return this.bulkPersistDocuments(models, () =>
      this.client.bulk({ docs: models })
    );
  }

  /**
   * @description Deletes a document from the database
   * @summary Removes a single document from the Nano database by its ID and returns the deleted document metadata
   * @param {string} tableName - The name of the table/collection
   * @param {string|number} id - The document identifier
   * @return {Promise<Record<string, any>>} A promise that resolves to the deleted document with metadata
   */
  override async delete<M extends Model>(
    tableName: Constructor<M>,
    id: PrimaryKeyType,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>> {
    return this.deleteDocument(
      tableName,
      id,
      (_id) => this.client.get(_id),
      (_id, rev) => this.client.destroy(_id, rev)
    );
  }

  /**
   * @description Deletes multiple documents from the database
   * @summary Performs a bulk delete operation for the provided IDs and returns the deleted documents metadata
   * @param {string} tableName - The name of the table/collection
   * @param {Array<string|number|bigint>} ids - Array of document identifiers to delete
   * @return {Promise<Array<Record<string, any>>>} A promise resolving to the deleted documents with metadata
   */
  override async deleteAll<M extends Model>(
    tableName: Constructor<M>,
    ids: PrimaryKeyType[],

    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<Record<string, any>[]> {
    const { log } = this.logCtx(args, this.deleteAll);
    const table = modelTableName(tableName);
    const keys = ids.map((id) => this.generateId(table, id as any));
    const results = await this.client.fetch({ keys }, { include_docs: true });

    const docs = results.rows.map((row, index) => {
      if ((row as any).error) throw new InternalError((row as any).error);
      if (!(row as any).doc)
        throw new InternalError(
          `Unable to load document ${(row as any).id ?? keys[index]}`
        );
      return Object.assign({}, (row as any).doc);
    });

    const deletion: DocumentBulkResponse[] = await this.client.bulk({
      docs: docs.map((doc) => ({
        _id: doc[CouchDBKeys.ID],
        _rev: doc[CouchDBKeys.REV],
        [CouchDBKeys.DELETED]: true,
      })),
    });
    deletion.forEach((d: DocumentBulkResponse, index: number) => {
      if (d.error)
        log.error(
          `Failed to delete document ${docs[index][CouchDBKeys.ID]}: ${d.error} ${d.reason ? `- ${d.reason}` : ""}`
        );
    });

    return docs.map((doc) =>
      this.assignMetadata({ ...doc }, doc[CouchDBKeys.REV] as string)
    );
  }

  /**
   * @description Executes a raw Mango query against the database
   * @summary Waits for any pending index creation to settle, then runs a Mango query using Nano's find API and optionally returns only the documents array. When the server returns a warning, it is logged once per query shape (selector, sort, `use_index`, fields, limit, and skip) with an actionable hint to declare a matching `@index` or set `use_index` on the query.
   * @template R - The expected response or document array type
   * @param {MangoQuery} rawInput - The Mango query to execute
   * @param {boolean} [docsOnly=true] - Whether to return only the docs array or the full response
   * @param {...ContextualArgs<Context<NanoFlags>>} args - Optional contextual arguments used to resolve the logger for warning output
   * @returns {Promise<R>} A promise that resolves to the query result, shaped according to docsOnly
   * @throws {Error} When the query fails and `parseError` maps the underlying error
   */
  override async raw<R>(
    rawInput: MangoQuery,
    docsOnly = true,
    ...args: ContextualArgs<Context<NanoFlags>>
  ): Promise<R> {
    try {
      await this.settleIndexes();
      const response: MangoResponse<R> = await this.client.find(rawInput);
      if (response.warning) {
        const { details, key } = buildRedactedMangoWarningDetails(
          rawInput,
          response.warning
        );
        if (this._loggedWarnings.track(key)) {
          const { log } = this.logCtx(args, this.raw);
          log.warn(
            `${response.warning} query=${safeJsonStringify(
              {
                ...details,
                hint: "Declare a matching @index on the model or set use_index on this query.",
              },
              2
            )}`
          );
        }
      }
      if (docsOnly) return response.docs as R;
      return response as R;
    } catch (e: any) {
      throw this.parseError(e);
    }
  }

  async view<R>(
    ddoc: string,
    viewName: string,
    options: Record<string, any>,
    ..._args: ContextualArgs<Context<NanoFlags>>
  ): Promise<ViewResponse<R>> {
    void _args;
    try {
      return (await this.client.view(
        ddoc,
        viewName,
        options
      )) as ViewResponse<R>;
    } catch (e: any) {
      throw this.parseError(e);
    }
  }

  /**
   * @description Establishes a connection to a Nano (CouchDB) server
   * @summary Creates and returns a Nano ServerScope using the given credentials, host, and protocol
   * @param {string} user - Username used for authentication
   * @param {string} pass - Password used for authentication
   * @param {string} [host="localhost:5984"] - Host and port of the CouchDB server
   * @param {("http"|"https")} [protocol="http"] - Protocol to use for the connection
   * @return {ServerScope} The Nano ServerScope connection
   */
  static connect(
    user: string,
    pass: string,
    host = "localhost:5984",
    protocol: "http" | "https" = "http",
    agent?: any
  ): ServerScope {
    const requestDefaults = agent ? { agent } : undefined;
    const con = Nano({
      url: `${protocol}://${user}:${pass}@${host}`,
      ...(requestDefaults ? { requestDefaults } : {}),
    });
    if (con && agent) {
      (con as any)._decafAgent = agent;
    }
    return con;
  }

  /**
   * @description Creates a new database on the Nano server
   * @summary Creates a new database with the specified name on the connected Nano server
   * @param {ServerScope} con - The Nano server connection
   * @param {string} name - The name of the database to create
   * @return {Promise<void>} A promise that resolves when the database is created
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Server
   *   A->>DB: db.create(name)
   *   alt Success
   *     DB-->>A: result with ok=true
   *   else Error
   *     DB-->>A: error
   *     A-->>A: throw parseError(e)
   *   else Not OK
   *     DB-->>A: result with ok=false
   *     A-->>A: throw parseError(error, reason)
   *   end
   */
  static async createDatabase(con: ServerScope, name: string) {
    let result: any;
    try {
      result = await con.db.create(name);
    } catch (e: any) {
      throw CouchDBAdapter.parseError(e);
    }
    const { ok, error, reason } = result;
    if (!ok) throw CouchDBAdapter.parseError(error as string, reason);
  }

  /**
   * @description Deletes a database from the Nano server
   * @summary Removes an existing database with the specified name from the connected Nano server
   * @param {ServerScope} con - The Nano server connection
   * @param {string} name - The name of the database to delete
   * @return {Promise<void>} A promise that resolves when the database is deleted
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant DB as Nano Server
   *   A->>DB: db.destroy(name)
   *   alt Success
   *     DB-->>A: result with ok=true
   *   else Error
   *     DB-->>A: error
   *     A-->>A: throw parseError(e)
   *   else Not OK
   *     DB-->>A: result with ok=false
   *     A-->>A: throw InternalError
   *   end
   */
  static async deleteDatabase(con: ServerScope, name: string) {
    let result;
    try {
      result = await con.db.destroy(name);
    } catch (e: any) {
      throw CouchDBAdapter.parseError(e);
    }
    const { ok } = result;
    if (!ok)
      throw new InternalError(`Failed to delete database with name ${name}`);
  }

  /**
   * @description Closes the keep-alive agent associated with a Nano connection
   * @summary Destroys the custom HTTP/HTTPS agent that was created during connection setup
   * @param {ServerScope} con - The Nano server connection whose agent should be destroyed
   */
  static closeConnection(con?: ServerScope | null) {
    if (!con) return;
    const agent = (con as any)?._decafAgent;
    if (agent && typeof agent.destroy === "function") {
      agent.destroy();
    }
  }

  /**
   * @description Creates a new user and grants access to a database
   * @summary Creates a new user in the Nano server and configures security to grant the user access to a specific database
   * @param {ServerScope} con - The Nano server connection
   * @param {string} dbName - The name of the database to grant access to
   * @param {string} user - The username to create
   * @param {string} pass - The password for the new user
   * @param {string[]} [roles=["reader", "writer"]] - The roles to assign to the user
   * @return {Promise<void>} A promise that resolves when the user is created and granted access
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant U as _users Database
   *   participant S as Security API
   *   A->>A: Create user object
   *   A->>U: insert(user)
   *   alt Success
   *     U-->>A: response with ok=true
   *     A->>S: PUT _security with user permissions
   *     alt Security Success
   *       S-->>A: security response with ok=true
   *     else Security Failure
   *       S-->>A: security response with ok=false
   *       A-->>A: throw InternalError
   *     end
   *   else Error
   *     U-->>A: error
   *     A-->>A: throw parseError(e)
   *   else Not OK
   *     U-->>A: response with ok=false
   *     A-->>A: throw InternalError
   *   end
   */
  static async createUser(
    con: ServerScope,
    dbName: string,
    user: string,
    pass: string,
    roles: string[] = ["reader", "writer"]
  ) {
    const users = con.db.use("_users");
    const usr = {
      _id: "org.couchdb.user:" + user,
      name: user,
      password: pass,
      roles: roles,
      type: "user",
    };
    try {
      const created: DocumentInsertResponse = await users.insert(
        usr as MaybeDocument
      );
      const { ok } = created;
      if (!ok) throw new InternalError(`Failed to create user ${user}`);
      const security: any = await con.request({
        db: dbName,
        method: "put",
        path: "_security",
        // headers: {
        //
        // },
        body: {
          admins: {
            names: [user],
            roles: [],
          },
          members: {
            names: [user],
            roles: roles,
          },
        },
      });
      if (!security.ok)
        throw new InternalError(
          `Failed to authorize user ${user} to db ${dbName}`
        );
    } catch (e: any) {
      throw CouchDBAdapter.parseError(e);
    }
  }

  /**
   * @description Deletes a user from the Nano server
   * @summary Removes an existing user from the Nano server
   * @param {ServerScope} con - The Nano server connection
   * @param {string} dbName - The name of the database (used for logging purposes)
   * @param {string} user - The username to delete
   * @return {Promise<void>} A promise that resolves when the user is deleted
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant U as _users Database
   *   A->>A: Generate user ID
   *   A->>U: get(id)
   *   U-->>A: user document
   *   A->>U: destroy(id, user._rev)
   *   alt Success
   *     U-->>A: success response
   *   else Error
   *     U-->>A: error
   *     A-->>A: throw parseError(e)
   *   end
   */
  static async deleteUser(con: ServerScope, dbName: string, user: string) {
    const users = con.db.use("_users");
    const id = "org.couchdb.user:" + user;
    try {
      const usr = await users.get(id);
      await users.destroy(id, usr._rev);
    } catch (e: any) {
      throw CouchDBAdapter.parseError(e);
    }
  }

  /**
   * @description Sets up decorations for Nano-specific model properties
   * @summary Configures decorators for created_by and updated_by fields in models to be automatically
   * populated with the user from the context when documents are created or updated
   * @return {void}
   * @mermaid
   * sequenceDiagram
   *   participant A as NanoAdapter
   *   participant D as Decoration
   *   participant R as Repository
   *   A->>R: key(PersistenceKeys.CREATED_BY)
   *   R-->>A: createdByKey
   *   A->>D: flavouredAs("nano")
   *   A->>D: for(createdByKey)
   *   A->>D: define(onCreate(createdByOnNanoCreateUpdate), propMetadata)
   *   A->>D: apply()
   *   A->>R: key(PersistenceKeys.UPDATED_BY)
   *   R-->>A: updatedByKey
   *   A->>D: flavouredAs("nano")
   *   A->>D: for(updatedByKey)
   *   A->>D: define(onCreate(createdByOnNanoCreateUpdate), propMetadata)
   *   A->>D: apply()
   */
  static override decoration() {
    super.decoration();
    Decoration.flavouredAs(NanoFlavour)
      .for(PersistenceKeys.CREATED_BY)
      .define(
        onCreate(createdByOnNanoCreateUpdate),
        propMetadata(PersistenceKeys.CREATED_BY, {})
      )
      .apply();

    Decoration.flavouredAs(NanoFlavour)
      .for(PersistenceKeys.UPDATED_BY)
      .define(
        onCreateUpdate(createdByOnNanoCreateUpdate),
        propMetadata(PersistenceKeys.UPDATED_BY, {})
      )
      .apply();
  }
}

Adapter.setCurrent(NanoFlavour);
