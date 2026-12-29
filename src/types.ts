import { AdapterFlags } from "@decaf-ts/core";

/**
 * @description Configuration flags for Nano database operations
 * @summary Extended repository flags that include user authentication information for Nano database connections
 * @interface NanoFlags
 * @memberOf module:for-nano
 */
export interface NanoFlags extends AdapterFlags {
  /**
   * @description When true, automatically attach generated named CouchDB indexes
   */
  forceNamedIndexes?: boolean;
  /**
   * @description Fallback strategy for aggregates and `groupBy` queries that cannot be served by a view
   * @summary `"paged"` (the default) runs a bounded paginated Mango document scan; `"error"` throws a `QueryError` before any manual scan occurs.
   * @default "paged"
   */
  aggregateFallback?: "paged" | "error";
  /**
   * @description Maximum number of documents a manual aggregate or groupBy scan may read
   * @summary Defaults to `50000`. Values of `0`, negative values, or `Infinity` disable the guard.
   * @default 50000
   */
  aggregateMaxDocs?: number;
  /**
   * @description Page size used while paging through documents in a manual aggregate or groupBy scan
   * @summary Defaults to `1000`; must be a positive finite number.
   * @default 1000
   */
  aggregatePageSize?: number;
  /**
   * @description User authentication information for Nano database connections
   */
  user: {
    /**
     * @description Username for authentication with the Nano database
     */
    name: string;
    /**
     * @description Optional array of roles assigned to the user
     */
    roles?: string[];
  };
}

/**
 * @description Connection configuration for Nano
 * @summary Defines the necessary parameters to establish a connection to a Nano (CouchDB) server and select a database
 * @property {string} user - Username to authenticate against the server
 * @property {string} password - Password to authenticate the user
 * @property {string} host - Host and port of the server (e.g., "localhost:5984") or full URL host without protocol
 * @property {string} dbName - The database name to use on the server
 * @typeDef NanoConfig
 * @memberOf module:for-nano
 */
export type NanoConfig = {
  couchUser: string;
  couchPassword: string;
  host: string;
  dbName: string;
  protocol: "http" | "https";
};
