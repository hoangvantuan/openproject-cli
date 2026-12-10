import { Command } from "commander";

import type { GroupRegistrar } from "./wp.js";

/**
 * #105 `op-cli grid list|get` (read-only, maintainer decision Q3). The
 * group is built here and added to the program only once it has a
 * command, so the empty seam adds nothing to `--help`. The registrar
 * receives `(program, runtime, helpers)`; take `runtime` and `helpers`
 * once a command needs them.
 */
export const registerGridGroup: GroupRegistrar = (program) => {
  const grid = new Command("grid")
    .description("Inspect grids, the widget layouts of My page, project overviews and boards (read-only)");
  // #105 adds its commands to `grid` here.
  if (grid.commands.length > 0) {
    program.addCommand(grid.copyInheritedSettings(program));
  }
};
