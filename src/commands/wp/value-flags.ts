/**
 * The attribute flags wp create and wp update share, and the local checks
 * that refuse a bad combination before any request.
 */

import { OpCliError, refuseCombined } from "../../core/errors.js";
import {
  SCALAR_OPTIONS,
  scalarFlag,
  validateScalars,
  type ScalarFlags,
} from "../../core/scalars.js";

/**
 * The value flags shared verbatim by one create and every stdin item. The
 * scalar attributes come from ScalarFlags, the one list the payload writer
 * also reads.
 */
export interface CreateValueFlags extends ScalarFlags {
  readonly type?: string;
  readonly status?: string;
  readonly priority?: string;
  readonly assignee?: string;
  readonly accountable?: string;
  /** Versions by name or id; `[""]` clears on update. */
  readonly version?: ReadonlyArray<string>;
  readonly observedIn?: ReadonlyArray<string>;
  readonly category?: string;
  /** A sprint or, exclusively, a backlog bucket (#46). */
  readonly sprint?: string;
  readonly bucket?: string;
  readonly parent?: string;
  readonly description?: string;
  readonly field?: Array<string>;
}

/**
 * Every value flag, once. A key added to CreateValueFlags fails to compile
 * until it is listed here, and this list feeds the stdin key check and the
 * update "touches something" guard, so a new flag cannot be forgotten in
 * either.
 */
export const VALUE_OPTIONS: Readonly<Record<keyof CreateValueFlags, true>> = {
  type: true,
  status: true,
  priority: true,
  assignee: true,
  accountable: true,
  version: true,
  observedIn: true,
  category: true,
  sprint: true,
  bucket: true,
  parent: true,
  description: true,
  field: true,
  start: true,
  due: true,
  estimate: true,
  remaining: true,
  done: true,
  storyPoints: true,
};

/** Flags whose empty value is refused: the attribute cannot be empty. */
const REQUIRED_VALUE_FLAGS: ReadonlyArray<"type" | "status" | "priority"> = [
  "type",
  "status",
  "priority",
];

/** Flags whose empty value clears the link on update. */
const CLEARABLE_LINK_FLAGS: ReadonlyArray<
  "assignee" | "accountable" | "category" | "sprint" | "bucket" | "parent"
> = [
  "assignee",
  "accountable",
  "category",
  "sprint",
  "bucket",
  "parent",
];

/**
 * A work package sits in a sprint or in a backlog bucket, never both, so
 * one command naming both is refused whatever the values (#46). Moving
 * between the two is one command per placement.
 */
export function refuseTwoPlacements(options: Pick<CreateValueFlags, "sprint" | "bucket">): void {
  refuseCombined(
    [
      options.sprint === undefined ? undefined : "--sprint",
      options.bucket === undefined ? undefined : "--bucket",
    ],
    "a work package sits in a sprint or in a backlog bucket; pass one of the two.",
  );
}

/** The repeatable version flags; their empty value is `[""]`. */
const VERSION_FLAGS = [
  { option: "version", flag: "--version" },
  { option: "observedIn", flag: "--observed-in" },
] as const;

/**
 * Refuse empty values that cannot mean anything, before any request: a
 * required attribute never clears, and a create has nothing to clear.
 * On update the clearable link flags pass through; the resolvers turn
 * their empty value into a null href.
 */
export function refuseEmptyValues(
  options: CreateValueFlags & { readonly subject?: string },
  mode: "create" | "update",
): void {
  if (mode === "update" && options.subject === "") {
    throw new OpCliError(
      "USAGE_ERROR",
      "--subject cannot be empty.",
      "a work package always has a subject; give the new text.",
    );
  }
  for (const flag of REQUIRED_VALUE_FLAGS) {
    if (options[flag] === "") {
      throw new OpCliError(
        "USAGE_ERROR",
        `--${flag} cannot be empty.`,
        `a work package always has a ${flag}; give a name or id.`,
      );
    }
  }
  for (const { option, flag } of VERSION_FLAGS) {
    const values = options[option];
    if (values === undefined || !values.includes("")) {
      continue;
    }
    if (mode === "create") {
      throw new OpCliError(
        "USAGE_ERROR",
        `${flag} cannot be empty on create.`,
        "there is nothing to clear on a new work package; leave the flag out.",
      );
    }
    if (values.length > 1) {
      throw new OpCliError(
        "USAGE_ERROR",
        `${flag} mixes a clearing "" with other values.`,
        `either pass ${flag} "" alone to clear, or give every occurrence a value.`,
      );
    }
  }
  validateScalars(options);
  if (mode === "create") {
    for (const option of SCALAR_OPTIONS) {
      if (options[option] === "") {
        throw new OpCliError(
          "USAGE_ERROR",
          `${scalarFlag(option)} cannot be empty on create.`,
          "there is nothing to clear on a new work package; leave the flag out.",
        );
      }
    }
    for (const flag of CLEARABLE_LINK_FLAGS) {
      if (options[flag] === "") {
        throw new OpCliError(
          "USAGE_ERROR",
          `--${flag} cannot be empty on create.`,
          "there is nothing to clear on a new work package; leave the flag out.",
        );
      }
    }
  }
}
