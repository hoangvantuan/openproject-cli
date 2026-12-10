import type { WpRegistrar } from "./wp.js";

/**
 * Seam for #82: `wp available-assignees|available-watchers|available-projects`
 * and `wp relation-candidates`. Registers nothing until #82 implements it.
 */
export const registerWpAvailableCommands: WpRegistrar = () => undefined;
