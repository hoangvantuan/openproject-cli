import type { WpRegistrar } from "./wp.js";

/**
 * Seam for #84: `wp comment-attachments|comment-attach|comment-reactions|
 * comment-react` and `wp reactions`. Registers nothing until #84
 * implements it.
 */
export const registerActivityCommands: WpRegistrar = () => undefined;
