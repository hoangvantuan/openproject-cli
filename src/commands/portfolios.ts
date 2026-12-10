import { Command } from "commander";

import type { WorkspaceKind } from "../context/projectref.js";
import type { GroupRegistrar } from "./wp.js";

/**
 * #112 `op-cli portfolio` and `op-cli program` (Enterprise only):
 * list|get|update|delete. Both groups come from one kind-parameterised
 * builder, as `project`/`workspace` do, so the two cannot drift. Each
 * group is added to the program only once it has a command, so the empty
 * seam adds nothing to `--help`. The registrar receives `(program,
 * runtime, helpers)`; pass `runtime` and `helpers` on to the builder
 * once a command needs them.
 */
export const registerPortfolioGroups: GroupRegistrar = (program) => {
  for (const kind of ["portfolio", "program"] as const) {
    const group = buildWorkspaceKindGroup(kind);
    if (group.commands.length > 0) {
      program.addCommand(group.copyInheritedSettings(program));
    }
  }
};

const DESCRIPTIONS: Readonly<Record<WorkspaceKind, string>> = {
  portfolio: "Inspect and manage portfolios; create them in the web UI (Enterprise only)",
  program: "Inspect and manage programs; create them in the web UI (Enterprise only)",
};

/** One group for one kind; the verbs are the same for both. */
function buildWorkspaceKindGroup(kind: WorkspaceKind): Command {
  const group = new Command(kind).description(DESCRIPTIONS[kind]);
  // #112 adds `list|get|update|delete` to `group` here, for both kinds.
  return group;
}
