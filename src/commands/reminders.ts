import type { GroupRegistrar, WpRegistrar } from "./wp.js";

/**
 * Seam for #87: `wp reminders` and `wp remind`. Registers nothing until
 * #87 implements it.
 */
export const registerWpReminderCommands: WpRegistrar = () => undefined;

/**
 * Seam for #87: the `reminder` group (`reminder list|update|delete`).
 * Registers nothing until #87 implements it.
 */
export const registerReminderGroup: GroupRegistrar = () => undefined;
