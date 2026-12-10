import type { Command } from "commander";

import type { MemberHelpers, ProjectRuntime } from "./project.js";

/**
 * A module that adds verbs under `op-cli project member` (and its
 * `workspace member` alias) after `add` and `remove`.
 */
export type MemberRegistrar = (member: Command, runtime: ProjectRuntime, helpers: MemberHelpers) => void;

/**
 * #100 Memberships: `project member get|update|available-projects`. Seam
 * from the W3 preparation slice; adds nothing yet.
 */
export const registerMemberCommands: MemberRegistrar = () => {
  // #100 adds its commands here.
};
