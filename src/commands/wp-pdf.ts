import type { WpRegistrar } from "./wp.js";

/**
 * Seam for #82: `wp pdf` (apiGetFile + saveDownload). Registers nothing
 * until #82 implements it.
 */
export const registerWpPdfCommand: WpRegistrar = () => undefined;
