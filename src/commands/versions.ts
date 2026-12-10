import type { GroupRegistrar } from "./wp.js";

/**
 * Seam for #88: the `version` group (`version list|get|create|update|
 * delete|projects|available-projects`; maintainer decision Q2). Not
 * `version.ts`, which builds `--version` output. Registers nothing until
 * #88 implements it.
 */
export const registerVersionGroup: GroupRegistrar = () => undefined;
