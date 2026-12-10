import type { GroupRegistrar } from "./wp.js";

/**
 * #99 Groups: `op-cli group list|get|create|update|delete`. Seam from the
 * W3 preparation slice; it calls `program.command("group")` only once it
 * has commands, so it adds nothing yet.
 */
export const registerGroupsGroup: GroupRegistrar = () => {
  // #99 adds the group here.
};
