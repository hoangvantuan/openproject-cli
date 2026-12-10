import { configDefaults, defineConfig } from "vitest/config";

// Agent worktrees live under .claude/worktrees inside the clone; without this,
// a run from the main checkout also collects every worktree's tests.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".claude/**"],
  },
});
