// query.ts imports this module, so only types are read from it at load time.
import type { QueryRegistrar } from "./query.js";

/**
 * #104 Query catalog: `query filters`, `query filter-get`, `query
 * column-get`, `query operator-get`, `query sort-by-get`, `query
 * available-projects`. Empty until #104 adds them.
 */
export const registerQueryCatalog: QueryRegistrar = () => {
  // #104 adds its commands here.
};
