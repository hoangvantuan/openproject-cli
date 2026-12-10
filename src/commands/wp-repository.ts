import type { WpRegistrar } from "./wp.js";

/**
 * Seam for #82: `wp revisions` and `wp repository-branches|repository-commits|
 * repository-issues|repository-merge-requests`. Registers nothing until #82
 * implements it.
 */
export const registerWpRepositoryCommands: WpRegistrar = () => undefined;
