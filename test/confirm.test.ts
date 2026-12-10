import { describe, expect, test } from "vitest";

import { requireConfirmation, type ConfirmationFlags, type DangerousChange } from "../src/core/confirm.js";
import { OpCliError } from "../src/core/errors.js";

// The gate's wording. Commands test their own refusals through run();
// this pins the verb option W3 adds (lock, change, …) and that the default
// stays the "remove" wording every existing refusal uses.

function refusal(flags: ConfirmationFlags, change: DangerousChange): OpCliError {
  try {
    requireConfirmation(flags, change);
  } catch (error) {
    if (error instanceof OpCliError) {
      return error;
    }
    throw error;
  }
  throw new Error("the gate let the change through");
}

const DELETE: DangerousChange = {
  command: "project delete",
  tier: "confirm",
  target: "project Demo (21)",
  accepts: ["21", "Demo"],
};

describe("requireConfirmation wording", () => {
  test("the default verb is remove, for both tiers and every refusal", () => {
    expect(refusal({}, { command: "wp delete", tier: "yes", target: "work package 5" }).message)
      .toBe("wp delete refuses to remove work package 5 without confirmation.");
    expect(refusal({}, DELETE).message)
      .toBe("project delete refuses to remove project Demo (21) without confirmation.");
    expect(refusal({ yes: true }, DELETE).message).toBe(
      "project delete does not accept --yes; it needs --confirm with the target typed back. "
        + "It would remove project Demo (21).",
    );
  });

  test("action names another verb in every refusal", () => {
    const lock: DangerousChange = { ...DELETE, command: "user lock", target: "user Alice (7)", accepts: ["7"], action: "lock" };
    expect(refusal({}, lock).message).toBe("user lock refuses to lock user Alice (7) without confirmation.");
    expect(refusal({ yes: true }, lock).message).toContain("It would lock user Alice (7).");
    expect(refusal({}, { command: "group update", tier: "yes", target: "group Developers (4)", action: "change" }).message)
      .toBe("group update refuses to change group Developers (4) without confirmation.");
  });

  test("a mismatched --confirm keeps its wording and the details", () => {
    const error = refusal({ confirm: "Dem" }, { ...DELETE, action: "lock", preview: "It has 3 members." });
    expect(error.code).toBe("CONFIRMATION_REQUIRED");
    expect(error.message).toBe(
      '--confirm "Dem" does not match project Demo (21); project delete wrote nothing. It has 3 members.',
    );
    expect(error.details).toEqual({
      command: "project delete",
      tier: "confirm",
      target: "project Demo (21)",
      preview: "It has 3 members.",
    });
  });

  test("the matching flag lets the change through", () => {
    expect(() => requireConfirmation({ confirm: "Demo" }, { ...DELETE, action: "lock" })).not.toThrow();
    expect(() => requireConfirmation({ yes: true }, { command: "x", tier: "yes", target: "t", action: "change" }))
      .not.toThrow();
  });
});
