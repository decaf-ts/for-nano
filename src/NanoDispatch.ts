import { Adapter, Context, ContextualArgs, Dispatch } from "@decaf-ts/core";
import {
  DatabaseChangesResponse,
  DatabaseChangesResultItem,
  DocumentScope,
  RequestError,
} from "nano";
import { InternalError, OperationKeys } from "@decaf-ts/db-decorators";
import { CouchDBKeys, MangoQuery } from "@decaf-ts/for-couchdb";
import { Model } from "@decaf-ts/decorator-validation";
import { NanoConfig, NanoFlags } from "./types";

/**
 * @description Dispatcher for Nano database change events
 * @summary Handles the subscription to and processing of database change events from a Nano database,
 * notifying observers when documents are created, updated, or deleted
 * @template DocumentScope - The Nano document scope type
 * @param {number} [timeout=5000] - Timeout in milliseconds for change feed requests
 * @class NanoDispatch
 * @example
 * ```typescript
 * // Create a dispatcher for a Nano database
 * const db = server.db.use('my_database');
 * const adapter = new NanoAdapter(db);
 * const dispatch = new NanoDispatch();
 *
 * // The dispatcher will automatically subscribe to changes
 * // and notify observers when documents change
 * ```
 * @mermaid
 * classDiagram
 *   class Dispatch {
 *     +initialize()
 *     +updateObservers()
 *   }
 *   class NanoDispatch {
 *     -observerLastUpdate?: string
 *     -attemptCounter: number
 *     -timeout: number
 *     +constructor(timeout)
 *     #changeHandler()
 *     #initialize()
 *   }
 *   Dispatch <|-- NanoDispatch
 */
export class NanoDispatch extends Dispatch<
  Adapter<NanoConfig, DocumentScope<any>, MangoQuery, Context<NanoFlags>>
> {
  private observerLastUpdate?: string;
  private attemptCounter: number = 0;

  private active: boolean = false;
  private changeFeed?: {
    stop?: () => void;
    cancel?: () => void;
    close?: () => void;
    destroy?: () => void;
    removeAllListeners?: () => void;
  };

  constructor(private timeout = 5000) {
    super();
  }

  /**
   * @description Closes the dispatcher
   * @summary Stops the dispatcher and cleans up any active subscriptions or resources
   * @return {Promise<void>} A promise that resolves when the dispatcher has been closed
   */
  override close(...args: ContextualArgs<Context<NanoFlags>>): Promise<void> {
    this.active = false;
    this.attemptCounter = 0;
    this.disposeChangeFeed();
    return super.close(...args);
  }

  /**
   * @description Processes database change events
   * @summary Handles the response from the Nano changes feed, processes the changes,
   * and notifies observers about document changes
   * @param {RequestError | null} error - Error object if the request failed
   * @param response - The changes response from Nano
   * @param {any} [headers] - Response headers (unused)
   * @return {Promise<void>} A promise that resolves when all changes have been processed
   * @mermaid
   * sequenceDiagram
   *   participant D as NanoDispatch
   *   participant L as Logger
   *   participant O as Observers
   *   Note over D: Receive changes from Nano
   *   alt Error in response
   *     D->>L: Log error
   *     D-->>D: Return early
   *   end
   *   alt Response is string
   *     D->>D: Parse JSON from string
   *   end
   *   D->>D: Process changes
   *   D->>D: Group changes by table and operation
   *   loop For each table
   *     loop For each operation
   *       D->>O: updateObservers(table, operation, ids)
   *       D->>D: Update observerLastUpdate
   *       D->>L: Log successful dispatch
   *     end
   *   end
   */
  protected async changeHandler(
    error: RequestError | null,
    response: (DatabaseChangesResponse | DatabaseChangesResultItem)[] | string,
    headers?: any,
    ctxArg?: Context<NanoFlags>
  ) {
    // The continuous feed can deliver a change that was already in flight when
    // the last observer left: `Adapter.unObserve()` clears `dispatch.adapter`
    // synchronously, so late events are ignored instead of dereferencing it.
    // A caller that already built the context (ctxArg) can still be handled;
    // `updateObservers` no-ops without an adapter.
    if (!this.adapter && !ctxArg) {
      this.log
        .for(this.changeHandler)
        .debug(`No adapter observed for dispatch; ignoring change event`);
      return;
    }
    const ctx =
      ctxArg ||
      ((await this.adapter!.context(
        OperationKeys.UPDATE,
        {},
        Model as any
      )) as Context<NanoFlags>);
    const log = ctx.logger.for(this.changeHandler);
    if (error) return log.error(`Error in change request: ${error}`);
    try {
      response = (
        typeof response === "string"
          ? response
              .split("\n")
              .filter((r) => !!r)
              .map((r) => JSON.parse(r))
          : response
      ) as DatabaseChangesResponse[];
    } catch (e: unknown) {
      return log.error(`Error parsing couchdb change feed: ${e}`);
    }
    const count = response.length;
    if (count > 0) {
      log.debug(`Received ${count} changes. processing...`);
      const changes = response
        .map((rec) => {
          if (!rec || typeof rec !== "object") return;
          const lastSeq = (rec as DatabaseChangesResponse).last_seq;
          if (lastSeq) {
            this.observerLastUpdate = lastSeq;
            return;
          }
          const r = rec as DatabaseChangesResultItem;
          if (!r.id || typeof r.id !== "string") return;
          const [table, id] = r.id.split(CouchDBKeys.SEPARATOR);
          if (!table || !id) return;
          if ((r as any).seq) this.observerLastUpdate = (r as any).seq;
          return {
            table: table,
            id: id,
            operation: r.deleted
              ? OperationKeys.DELETE
              : r.changes[r.changes.length - 1].rev.split("-")[0] === "1"
                ? OperationKeys.CREATE
                : OperationKeys.UPDATE,
            step: r.changes[r.changes.length - 1].rev,
          };
        })
        .reduce(
          (
            accum: Record<
              string,
              Record<
                string,
                {
                  ids: Set<any>;
                  step: string;
                }
              >
            >,
            r
          ) => {
            if (!r) return accum;
            const { table, id, operation, step } = r as {
              table: string;
              id: string;
              operation: OperationKeys;
              step: string;
            };
            if (!accum[table]) accum[table] = {};
            if (!accum[table][operation])
              accum[table][operation] = { ids: new Set(), step: step };
            accum[table][operation].ids.add(id);
            accum[table][operation].step = step;
            return accum;
          },
          {}
        );

      for (const table of Object.keys(changes)) {
        for (const op of Object.keys(changes[table])) {
          try {
            await this.updateObservers(
              table,
              op,
              [...changes[table][op].ids.values()],
              ctx
            );
            log.verbose(`Observer refresh dispatched by ${op} for ${table}`);
            log.debug(`pks: ${Array.from(changes[table][op].ids.values())}`);
          } catch (e: unknown) {
            log.error(
              `Failed to dispatch observer refresh for ${table}, op ${op}: ${e}`
            );
          }
        }
      }
    }
  }

  /**
   * @description Initializes the dispatcher and subscribes to database changes
   * @summary Sets up the continuous changes feed subscription to the Nano database
   * and handles reconnection attempts if the connection fails
   * @return {Promise<void>} A promise that resolves when the subscription is established
   * @mermaid
   * sequenceDiagram
   *   participant D as NanoDispatch
   *   participant S as subscribeToCouch
   *   participant DB as Nano Database
   *   participant L as Logger
   *   D->>S: Call subscribeToCouch
   *   S->>S: Check adapter and native
   *   alt No adapter or native
   *     S-->>S: throw InternalError
   *   end
   *   S->>DB: changes(options, changeHandler)
   *   alt Success
   *     DB-->>S: Subscription established
   *     S-->>D: Promise resolves
   *     D->>L: Log successful subscription
   *   else Error
   *     DB-->>S: Error
   *     S->>S: Increment attemptCounter
   *     alt attemptCounter > 3
   *       S->>L: Log error
   *       S-->>D: Promise rejects
   *     else attemptCounter <= 3
   *       S->>L: Log retry
   *       S->>S: Wait timeout
   *       S->>S: Recursive call to subscribeToCouch
   *     end
   *   end
   */
  protected override async initialize(): Promise<void> {
    const log = this.log.for(this.initialize);
    const subLog = log.for(subscribeToCouch);
    async function subscribeToCouch(this: NanoDispatch): Promise<void> {
      if (!this.adapter)
        throw new InternalError(`No adapter/native observed for dispatch`);
      const client = (this.adapter as any).client;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = async () => {
        if (!this.active) return;
        try {
          const response = await client.changes({
            since: this.observerLastUpdate || "now",
            include_docs: false,
          });
          this.observerLastUpdate = response?.last_seq || this.observerLastUpdate;
          if (response?.results?.length) {
            await this.changeHandler(null, response.results);
          }
        } catch (e: unknown) {
          subLog.error(`Failed to read couchdb changes: ${e}`);
        }
        if (!this.active) return;
        timer = setTimeout(poll, 250);
        timer.unref?.();
      };
      this.changeFeed = {
        stop: () => {
          if (timer) clearTimeout(timer);
        },
      };
      void poll();
    }

    this.active = true;
    subscribeToCouch
      .call(this)
      .then(() => {
        this.log.info(`Subscribed to couchdb changes`);
      })
      .catch((e: unknown) => {
        // Never rethrow from a detached promise: that becomes an unhandled
        // rejection and terminates the process.
        this.log.error(`Failed to subscribe to couchdb changes: ${e}`);
      });
  }

  private disposeChangeFeed() {
    if (!this.changeFeed) return;
    this.changeFeed.stop?.();
    this.changeFeed.cancel?.();
    this.changeFeed.close?.();
    this.changeFeed.destroy?.();
    this.changeFeed.removeAllListeners?.();
    this.changeFeed = undefined;
  }
}
