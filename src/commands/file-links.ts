import type { WpRegistrar } from "./wp.js";

/**
 * Seam for #86: `wp file-links` and `wp file-link-get|file-link-url|
 * file-link-delete`. Registers nothing until #86 implements it.
 */
export const registerFileLinkCommands: WpRegistrar = () => undefined;
