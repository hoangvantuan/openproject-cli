// wp.ts imports this module, so only types are read from it at load time.
import type { WpRegistrar } from "./wp.js";

/**
 * #110 Custom actions (Enterprise only): `wp custom-actions <wp>` and
 * `wp custom-action-run <wp> <action>`. Empty until #110 adds them. The
 * registrar receives `(wp, runtime, helpers)`; take `runtime` and
 * `helpers` once a command needs them.
 */
export const registerWpCustomActionCommands: WpRegistrar = () => {
  // #110 adds its commands to `wp` here.
};
