import { Option, type Command } from "commander";

import { OpCliError } from "./errors.js";

/**
 * The confirmation tier of a dangerous command (ADR-0007), the same value
 * the coverage ledger records per operation: `yes` for a narrow blast
 * radius, `confirm` for a wide one, where the caller types the target back.
 */
export type Tier = "yes" | "confirm";

/** The parsed flags `confirmationOptions` declares. */
export interface ConfirmationFlags {
  readonly yes?: boolean;
  readonly confirm?: string;
}

/**
 * Declares the tier's flag on a command: `--yes`, or `--confirm <target>`.
 * A `confirm` command also takes a hidden `--yes`, only so it can refuse
 * it with a hint naming `--confirm` instead of an unknown-option error.
 */
export function confirmationOptions(command: Command, tier: Tier): Command {
  if (tier === "yes") {
    return command.option("--yes", "confirm the change; without it nothing is written");
  }
  return command
    .option(
      "--confirm <target>",
      "the target's exact id or name, typed back to confirm; without it nothing is written",
    )
    .addOption(new Option("--yes").hideHelp());
}

/** One dangerous change, as the gate describes it. */
export interface DangerousChange {
  /** The command path, e.g. "project delete". */
  readonly command: string;
  readonly tier: Tier;
  /** What is changed, e.g. "project Demo (21)". */
  readonly target: string;
  /** Tier `confirm`: every exact spelling `--confirm` accepts. */
  readonly accepts?: ReadonlyArray<string>;
  /** The blast radius, read before the gate: one or more sentences. */
  readonly preview?: string;
  /**
   * The verb the refusal uses, e.g. "lock" or "change": "refuses to lock
   * user Alice (7)". Default "remove".
   */
  readonly action?: string;
}

/**
 * The gate: returns when the flags confirm the change, and otherwise
 * throws CONFIRMATION_REQUIRED, before anything is written, with or
 * without a terminal. Call it after the reads that resolve the target and
 * describe its blast radius, and before the first write.
 */
export function requireConfirmation(
  flags: ConfirmationFlags,
  change: DangerousChange,
): void {
  if (change.tier === "yes" ? flags.yes === true : matches(flags.confirm, change)) {
    return;
  }
  const action = change.action ?? "remove";
  const preview = change.preview === undefined ? "" : ` ${change.preview}`;
  const details = {
    command: change.command,
    tier: change.tier,
    target: change.target,
    ...(change.preview === undefined ? {} : { preview: change.preview }),
  };
  if (change.tier === "yes") {
    throw new OpCliError(
      "CONFIRMATION_REQUIRED",
      `${change.command} refuses to ${action} ${change.target} without confirmation.${preview}`,
      "repeat the command with --yes to confirm.",
      details,
    );
  }
  const hint = `repeat the command with --confirm followed by the exact id or name of ${change.target}.`;
  if (flags.confirm !== undefined) {
    throw new OpCliError(
      "CONFIRMATION_REQUIRED",
      `--confirm ${JSON.stringify(flags.confirm)} does not match ${change.target}; `
        + `${change.command} wrote nothing.${preview}`,
      hint,
      details,
    );
  }
  const reason = flags.yes === true
    ? `${change.command} does not accept --yes; it needs --confirm with the target typed back. `
      + `It would ${action} ${change.target}.`
    : `${change.command} refuses to ${action} ${change.target} without confirmation.`;
  throw new OpCliError(
    "CONFIRMATION_REQUIRED",
    `${reason}${preview}`,
    hint,
    details,
  );
}

function matches(typed: string | undefined, change: DangerousChange): boolean {
  return typed !== undefined && (change.accepts ?? []).includes(typed);
}
