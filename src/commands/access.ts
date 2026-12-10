import type { GroupRegistrar } from "./wp.js";

/**
 * #100 Access records: the `op-cli role`, `action` and `capability`
 * groups. Seam from the W3 preparation slice; each group is added with
 * `program.command(<noun>)` only once it has commands, so it adds nothing
 * yet. Membership commands live in members.ts.
 */
export const registerAccessGroups: GroupRegistrar = () => {
  // #100 adds the role, action and capability groups here.
};
