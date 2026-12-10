import type { GroupRegistrar } from "./wp.js";

/**
 * Seam for #92: the `schedule` group (work schedule: days, week days,
 * non-working days). Registers nothing until #92 implements it.
 */
export const registerScheduleGroup: GroupRegistrar = () => undefined;
