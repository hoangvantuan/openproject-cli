// project.ts imports this module, so only types are read from it.
import type { ProjectRegistrar } from "./project.js";

/**
 * #103 Project lookups: `project assignees` and `project
 * available-parents`. Empty until #103 adds them; an empty registrar
 * adds nothing to `--help`.
 */
export const registerProjectLookups: ProjectRegistrar = () => {
  // #103 adds its commands here.
};
