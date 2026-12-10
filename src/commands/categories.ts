import type { GroupRegistrar } from "./wp.js";

/**
 * Seam for #88: the `category` group (`category get`; API v3 has no
 * category writes). Registers nothing until #88 implements it.
 */
export const registerCategoryGroup: GroupRegistrar = () => undefined;
