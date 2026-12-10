import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { emitRows, rowViewOf, type ParsedOptions } from "../core/define.js";
import { OpCliError, unknownIfUnfinished, writeFailure, type WriteWording } from "../core/errors.js";
import { requireFeatureBelow, type Feature } from "../core/feature.js";
import { flattenHalRecord, isFlatLink } from "../core/hal.js";
import { apiDeleteRaw, apiGet, apiGetLocation } from "../core/http.js";
import { halElements } from "../core/paginate.js";
import { isIdForm, matchByName, rankByCloseness, type NamedEntry } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import type { WpRegistrar } from "./wp.js";

/**
 * File links: references from a work package to files kept in an
 * external file storage (Nextcloud, OneDrive/SharePoint). Not
 * attachments: the file stays on the storage, and deleting a link never
 * touches it. Creating one needs the storage's own file id, so it waits
 * for the storage commands (#106).
 */
export const FILE_STORAGES: Feature = { name: "File storages", edition: "community", module: true };

const FILE_LINKS_ROOT = "/api/v3/file_links";

const FILE_LINK_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "MIME", field: "mimeType" },
  { title: "STORAGE", field: "storage" },
  { title: "CREATED", field: "createdAt" },
] as const;

interface CommonOptions {
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
}

/**
 * One file link as a flat record (ADR-0003), with the linked file's name
 * and MIME type lifted out of `originData` so they can be columns and
 * `--fields` names; `originData` itself stays whole.
 */
function fileLinkRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  const origin = record.originData as Record<string, unknown> | null | undefined;
  const pick = (key: string): unknown => (typeof origin === "object" && origin !== null ? origin[key] ?? null : null);
  return { id: record.id, name: pick("name"), mimeType: pick("mimeType"), ...record };
}

function requireFileLinkId(reference: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `file link "${reference}" is not an id.`,
      "file links are addressed by their numeric id; run op-cli wp file-links <id>.",
    );
  }
}

function fileLinkNotFound(reference: string): OpCliError {
  return new OpCliError(
    "NOT_FOUND",
    `file link ${reference} does not exist or is not visible to you.`,
    "check the id; run op-cli wp file-links <id> to list a work package's file links.",
  );
}

/** Runs a read of one file link's resource, wording its 404. */
async function readFileLink<T>(reference: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof OpCliError && error.code === "NOT_FOUND") {
      throw fileLinkNotFound(reference);
    }
    throw error;
  }
}

async function getFileLink(profile: ActiveProfile, reference: string): Promise<Record<string, unknown>> {
  return fileLinkRow(await readFileLink(
    reference,
    () => apiGet(profile.instanceUrl, profile.apiKey, `${FILE_LINKS_ROOT}/${reference}`),
  ));
}

/**
 * The storage id `--storage` names, checked against the storages visible
 * to the caller: a name is matched exactly, an id must be one of them.
 * The instance answers an unknown storage id in the filter with a bare
 * "filters is malformed" 400 (seen live on 18.0.2), so it is refused here
 * with the valid values instead.
 */
async function resolveStorage(profile: ActiveProfile, raw: string): Promise<string> {
  const entries: Array<NamedEntry<number>> = [];
  const get = (path: string): Promise<unknown> => apiGet(profile.instanceUrl, profile.apiKey, path);
  for await (const element of halElements<{ id?: unknown; name?: unknown }>(get, "/api/v3/storages")) {
    if (typeof element.id === "number" && typeof element.name === "string") {
      entries.push({ name: element.name, owner: "storage", value: element.id });
    }
  }
  if (isIdForm(raw) && entries.some((entry) => String(entry.value) === raw)) {
    return raw;
  }
  const match = matchByName(raw, entries);
  if (match.kind === "unique") {
    return String(match.entry.value);
  }
  if (match.kind === "ambiguous") {
    throw new OpCliError(
      "USAGE_ERROR",
      `storage "${raw}" is ambiguous. Candidates: ${match.candidates.map((entry) => String(entry.value)).join(", ")}.`,
      "repeat --storage with the id of one candidate.",
    );
  }
  const names = entries.map((entry) => entry.name);
  throw new OpCliError(
    "USAGE_ERROR",
    names.length === 0
      ? `storage "${raw}" not found; no storage is visible to you.`
      : `storage "${raw}" not found. Valid values, closest first: ${rankByCloseness(raw, names).join(", ")}.`,
    "storage names are matched exactly; --storage also takes a storage id.",
  );
}

function linkText(value: unknown, noun: string): string {
  if (!isFlatLink(value) || (value.id === null && value.name === null)) {
    return `an unknown ${noun}`;
  }
  if (value.id === null) {
    return `${noun} ${String(value.name)}`;
  }
  return value.name === null ? `${noun} ${String(value.id)}` : `${noun} ${String(value.id)} (${value.name})`;
}

function describeFileLink(row: Record<string, unknown>): string {
  const name = typeof row.name === "string" ? row.name : "an unnamed file";
  const storage = isFlatLink(row.storage) && row.storage.name !== null
    ? `storage ${row.storage.name}`
    : linkText(row.storage, "storage");
  return `Links ${name} on ${storage} to ${linkText(row.container, "work package")}; `
    + "the file itself stays on the storage.";
}

const COMMON = (command: Command, json: string): Command => command
  .option("--json", json)
  .option("--fields <list>", "comma-separated columns to show")
  .option("--profile <name>", "use this profile for this command only")
  .option("--project <name-or-id>", "override the profile default project");

/** `wp file-links`, `wp file-link-get`, `wp file-link-url`, `wp file-link-delete`. */
export const registerFileLinkCommands: WpRegistrar = (wp, runtime, helpers) => {
  COMMON(wp.command("file-links")
    .description("List the files a work package links in external file storages (not attachments)")
    .argument("<id>", "work package id")
    .option("--storage <name-or-id>", "only the links to files in this storage"), "emit a flat JSON array")
    .action(async (reference: string, options: ParsedOptions & { storage?: string }) => {
      runtime.setJsonMode(options.json === true);
      // --fields misuse is refused before any traffic.
      rowViewOf(FILE_LINK_COLUMNS, options);
      helpers.requireWpId(reference);
      const profile = await helpers.openProfile(runtime, options as CommonOptions);
      const root = `/api/v3/work_packages/${reference}/file_links`;
      const storage = options.storage === undefined ? undefined : await resolveStorage(profile, options.storage);
      const path = storage === undefined
        ? root
        : `${root}?filters=${encodeURIComponent(JSON.stringify([{ storage: { operator: "=", values: [storage] } }]))}`;
      const get = (page: string): Promise<unknown> => apiGet(profile.instanceUrl, profile.apiKey, page);
      // The feature check wraps the first page only (ADR-0008).
      const first = await requireFeatureBelow(
        FILE_STORAGES,
        root,
        async () => {
          try {
            return await get(`/api/v3/work_packages/${reference}`);
          } catch (error) {
            if (error instanceof OpCliError && error.code === "NOT_FOUND") {
              throw new OpCliError(
                "NOT_FOUND",
                `work package ${reference} does not exist or is not visible to you.`,
                "check the id; run op-cli wp list to find work packages.",
              );
            }
            throw error;
          }
        },
        () => get(path),
      );
      let pending: unknown = first;
      const pageAfterFirst = async (page: string): Promise<unknown> => {
        if (pending === undefined) {
          return get(page);
        }
        const page1 = pending;
        pending = undefined;
        return page1;
      };
      const rows: Array<Record<string, unknown>> = [];
      for await (const element of halElements(pageAfterFirst, path)) {
        rows.push(fileLinkRow(element));
      }
      emitRows(runtime, FILE_LINK_COLUMNS, rows, options);
    });

  COMMON(wp.command("file-link-get")
    .description("Show one file link: the linked file, its storage and its work package")
    .argument("<file-link-id>", "id of the file link, as listed by `wp file-links`"), "emit a flat JSON record")
    .action(async (reference: string, options: CommonOptions) => {
      runtime.setJsonMode(options.json === true);
      requireFileLinkId(reference);
      const profile = await helpers.openProfile(runtime, options);
      helpers.renderRecord(runtime, options, await getFileLink(profile, reference));
    });

  wp.command("file-link-url")
    .description("Print the storage URL that opens a linked file (never followed; the storage has its own login)")
    .argument("<file-link-id>", "id of the file link, as listed by `wp file-links`")
    .option("--location", "the URL of the folder that holds the file instead")
    .option("--download", "a fresh download URL for the file instead")
    .option("--json", "emit { id, url, kind }")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: CommonOptions & { location?: boolean; download?: boolean }) => {
      runtime.setJsonMode(options.json === true);
      requireFileLinkId(reference);
      if (options.location === true && options.download === true) {
        throw new OpCliError(
          "USAGE_ERROR",
          "--location and --download cannot be combined.",
          "pass --location for the folder, --download for the file, or neither to open the file.",
        );
      }
      const kind = options.download === true ? "download" : options.location === true ? "location" : "open";
      const path = kind === "download"
        ? `${FILE_LINKS_ROOT}/${reference}/download`
        : `${FILE_LINKS_ROOT}/${reference}/open${kind === "location" ? "?location=true" : ""}`;
      const profile = await helpers.openProfile(runtime, options);
      const url = await readFileLink(reference, () => apiGetLocation(profile.instanceUrl, profile.apiKey, path));
      runtime.write(options.json === true
        ? `${JSON.stringify({ id: Number(reference), url, kind })}\n`
        : `${url}\n`);
    });

  confirmationOptions(wp.command("file-link-delete")
    .description("Delete one file link after explicit confirmation; the file stays on its storage")
    .argument("<file-link-id>", "id of the file link, as listed by `wp file-links`"), "yes")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: CommonOptions & ConfirmationFlags) => {
      requireFileLinkId(reference);
      const profile = await helpers.openProfile(runtime, options);
      const row = await getFileLink(profile, reference);
      requireConfirmation(options, {
        command: "wp file-link-delete",
        tier: "yes",
        target: `file link ${reference}`,
        preview: describeFileLink(row),
      });
      const wording: WriteWording = {
        action: "delete",
        unknown: "whether the file link was deleted is unknown",
        check: `run op-cli wp file-link-get ${reference} before repeating the command.`,
      };
      const response = await unknownIfUnfinished(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, `${FILE_LINKS_ROOT}/${reference}`),
        wording,
      );
      if (response.status === 404) {
        throw fileLinkNotFound(reference);
      }
      if (response.status >= 400) {
        throw writeFailure(response.status, response.body, wording);
      }
      runtime.write(`Deleted file link ${reference}.\n`);
    });
};
