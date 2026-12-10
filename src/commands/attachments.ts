import { openAsBlob } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { Command } from "commander";

import { confirmationOptions, requireConfirmation, type ConfirmationFlags } from "../core/confirm.js";
import { defineCollectionCommand } from "../core/define.js";
import {
  OpCliError,
  refuseCombined,
  unknownIfUnfinished,
  writeFailure,
  type WriteWording,
} from "../core/errors.js";
import { flattenHalRecord, formattableRaw } from "../core/hal.js";
import {
  apiDeleteRaw,
  apiGet,
  apiGetBytes,
  apiPostMultipartRaw,
} from "../core/http.js";
import { isIdForm } from "../context/resolve.js";
import type { ActiveProfile } from "../context/profile.js";
import type { GroupRegistrar, GroupRuntime, WpHelpers } from "./wp.js";

/** What the attachment commands need from their host; any group runtime has it. */
export type AttachmentRuntime = Pick<
  GroupRuntime,
  "resolve" | "write" | "writeBytes" | "writeErr" | "setJsonMode"
>;

export const ATTACHMENT_COLUMNS = [
  { title: "ID", field: "id" },
  { title: "FILE NAME", field: "fileName" },
  { title: "SIZE", field: "fileSize" },
  { title: "CONTENT TYPE", field: "contentType" },
  { title: "AUTHOR", field: "author" },
  { title: "CREATED", field: "createdAt" },
] as const;

/**
 * One attachment as the flat record every attachment command shows: the
 * whole flattened resource (ADR-0003), with the Formattable description
 * reduced to its markdown. `--fields` is the projection.
 */
export function attachmentRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  if (!("description" in record)) {
    return record;
  }
  const description = formattableRaw(record.description);
  return { ...record, description: description === "" ? null : description };
}

/** The attributes of an attachment the API documents; a --fields name is checked against them. */
const ATTACHMENT_RECORD_SHAPE: Record<string, unknown> = Object.fromEntries(
  [
    "id", "title", "fileName", "fileSize", "description", "status",
    "contentType", "digest", "createdAt", "author", "container",
  ].map((field) => [field, null]),
);

function requireId(reference: string, what: string): void {
  if (!isIdForm(reference)) {
    throw new OpCliError(
      "USAGE_ERROR",
      `${what} "${reference}" is not an id.`,
      `${what}s are addressed by their numeric id.`,
    );
  }
}

/** The size ceiling of the instance, or undefined when it names none. */
async function maximumFileSize(profile: ActiveProfile): Promise<number | undefined> {
  const configuration = await apiGet(
    profile.instanceUrl,
    profile.apiKey,
    "/api/v3/configuration",
  ) as { maximumAttachmentFileSize?: unknown } | null;
  const limit = configuration?.maximumAttachmentFileSize;
  return typeof limit === "number" && limit > 0 ? limit : undefined;
}

/**
 * The container an upload attaches to: a work package today, a comment,
 * meeting, or post later. The caller has already checked its id.
 */
export interface AttachmentContainer {
  /** Its attachments collection, e.g. `/api/v3/work_packages/5/attachments`. */
  readonly path: string;
  /** The command that lists its attachments, e.g. `op-cli wp attachments 5`. */
  readonly listCommand: string;
}

/** What an upload says when its outcome cannot be known. */
const UPLOAD_WRITE = (container: AttachmentContainer): WriteWording => ({
  action: "upload",
  unknown: "whether the file was attached is unknown",
  check: `run ${container.listCommand} before repeating the command.`,
});

async function pathKind(path: string): Promise<"file" | "directory" | "other" | "missing"> {
  try {
    const info = await stat(path);
    return info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
  } catch {
    return "missing";
  }
}

/** The flags every upload command accepts. */
export interface UploadOptions {
  description?: string;
  name?: string;
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
}

/**
 * Uploads one file as an attachment of `container` and prints the
 * record: every local refusal first, then the instance's size ceiling,
 * then one multipart POST that is never retried (ADR-0002).
 */
export async function uploadAttachment(
  runtime: AttachmentRuntime,
  helpers: WpHelpers,
  container: AttachmentContainer,
  path: string,
  options: UploadOptions,
): Promise<void> {
  // --fields is checked against the columns every attachment record has,
  // so a typo is refused before the upload and a repeat cannot attach
  // the file twice.
  helpers.selectedFields(options.fields, ATTACHMENT_RECORD_SHAPE);
  // Every refusal that needs no network comes before the first request,
  // so a repeated command can never upload twice.
  const kind = await pathKind(path);
  if (kind !== "file") {
    throw new OpCliError(
      "USAGE_ERROR",
      kind === "missing"
        ? `file "${path}" does not exist or is not readable.`
        : `"${path}" is not a regular file.`,
      "pass the path of a readable file.",
    );
  }
  const fileName = options.name ?? basename(path);
  if (fileName === "") {
    throw new OpCliError("USAGE_ERROR", "--name must not be empty.");
  }
  const size = (await stat(path)).size;
  const profile = await helpers.openProfile(runtime, options);
  const limit = await maximumFileSize(profile);
  if (limit !== undefined && size > limit) {
    throw new OpCliError(
      "USAGE_ERROR",
      `"${path}" is ${String(size)} bytes; the instance accepts at most ${String(limit)} bytes per attachment.`,
      "attach a smaller file.",
    );
  }
  let blob: Blob;
  try {
    blob = await openAsBlob(path);
  } catch {
    throw new OpCliError(
      "USAGE_ERROR",
      `file "${path}" does not exist or is not readable.`,
      "pass the path of a readable file.",
    );
  }
  const form = new FormData();
  form.append("metadata", JSON.stringify({
    fileName,
    ...(options.description === undefined ? {} : { description: { raw: options.description } }),
  }));
  form.append("file", blob, fileName);
  const response = await unknownIfUnfinished(
    () => apiPostMultipartRaw(profile.instanceUrl, profile.apiKey, container.path, form),
    UPLOAD_WRITE(container),
  );
  if (response.status < 200 || response.status >= 300) {
    throw writeFailure(response.status, response.body, UPLOAD_WRITE(container));
  }
  helpers.renderRecord(
    runtime,
    options,
    attachmentRow(response.body),
    "the file was attached",
  );
}

/** The flags of every download-to-file command (`--output`, `--force`, `--json`). */
export interface DownloadOptions {
  output?: string;
  force?: boolean;
  json?: boolean;
}

/**
 * The local refusals of a download, to run before any request: bytes on
 * stdout carry no JSON record, and there is no file to overwrite there.
 */
export function refuseDownloadCombinations(options: DownloadOptions): void {
  const toStdout = options.output === "-";
  refuseCombined(
    [toStdout ? "--output -" : undefined, options.json === true ? "--json" : undefined],
    "--output - writes the file's bytes to stdout; drop --json or write to a path.",
  );
  refuseCombined(
    [toStdout ? "--output -" : undefined, options.force === true ? "--force" : undefined],
    "--output - writes to stdout, where there is no file to overwrite.",
  );
}

/** What saveDownload fetches and how to name it. */
export interface DownloadSource {
  /** The id the JSON record reports. */
  readonly id: number;
  /** The file name when known before the download (attachment metadata). */
  readonly fileName?: string;
  /** The name used when neither the caller nor the server names the file. */
  readonly fallbackName: string;
  /** Fetches the bytes; may name the file (Content-Disposition). */
  readonly fetch: () => Promise<{ readonly bytes: Uint8Array; readonly fileName?: string }>;
}

/** The server's name is never trusted as a path: only its last segment. */
function safeName(name: string | undefined): string | undefined {
  return basename(name ?? "") || undefined;
}

/**
 * Saves a download the way `wp attachment-download` does: `--output -`
 * streams the bytes to stdout; otherwise the file goes to `--output` (a
 * file, or a directory that receives the file's own name) or the file's
 * own name in the working directory, and an existing file is refused
 * without `--force`. The target is checked before the download whenever
 * its name is already known. Call refuseDownloadCombinations first.
 */
export async function saveDownload(
  runtime: Pick<AttachmentRuntime, "write" | "writeBytes">,
  options: DownloadOptions,
  source: DownloadSource,
): Promise<void> {
  if (options.output === "-") {
    runtime.writeBytes((await source.fetch()).bytes);
    return;
  }
  const outputIsDirectory = options.output !== undefined
    && await pathKind(options.output) === "directory";
  let fileName = safeName(source.fileName);
  let fetched: Awaited<ReturnType<DownloadSource["fetch"]>> | undefined;
  if (fileName === undefined && (options.output === undefined || outputIsDirectory)) {
    // Only the download can name the file, and the target needs the name.
    fetched = await source.fetch();
    fileName = safeName(fetched.fileName);
  }
  const named = fileName ?? source.fallbackName;
  const target = options.output === undefined
    ? named
    : outputIsDirectory ? join(options.output, named) : options.output;
  const existing = await pathKind(target);
  if (existing === "directory" || (existing !== "missing" && options.force !== true)) {
    throw new OpCliError(
      "USAGE_ERROR",
      existing === "directory"
        ? `"${target}" is a directory.`
        : `"${target}" already exists.`,
      existing === "directory"
        ? "pass --output with a file path."
        : "pass --force to overwrite it, or --output with another path.",
    );
  }
  fetched ??= await source.fetch();
  const bytes = fetched.bytes;
  const savedName = fileName ?? safeName(fetched.fileName) ?? source.fallbackName;
  try {
    // "wx" keeps the no-overwrite promise even if the file appeared since
    // the check above.
    await writeFile(target, bytes, { flag: options.force === true ? "w" : "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new OpCliError(
      "USAGE_ERROR",
      code === "EEXIST"
        ? `"${target}" already exists.`
        : `cannot write "${target}": ${code ?? "unknown error"}.`,
      code === "EEXIST"
        ? "pass --force to overwrite it, or --output with another path."
        : "pass --output with a writable path.",
    );
  }
  if (options.json === true) {
    runtime.write(`${JSON.stringify({
      id: source.id,
      fileName: savedName,
      path: target,
      size: bytes.length,
    })}\n`);
    return;
  }
  runtime.write(`Saved ${target} (${String(bytes.length)} bytes).\n`);
}

async function download(
  runtime: AttachmentRuntime,
  helpers: WpHelpers,
  reference: string,
  options: DownloadOptions & { profile?: string; project?: string },
): Promise<void> {
  requireId(reference, "attachment");
  refuseDownloadCombinations(options);
  const profile = await helpers.openProfile(runtime, options);
  const contentPath = `/api/v3/attachments/${reference}/content`;
  // Bytes on stdout need no name, so the metadata read is skipped there.
  const meta = options.output === "-"
    ? undefined
    : attachmentRow(await apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/attachments/${reference}`));
  const fallbackName = `attachment-${reference}`;
  // A record without a usable name still names the file before the download.
  const fileName = meta === undefined
    ? undefined
    : safeName(typeof meta.fileName === "string" ? meta.fileName : undefined) ?? fallbackName;
  await saveDownload(runtime, options, {
    id: Number(reference),
    ...(fileName === undefined ? {} : { fileName }),
    fallbackName,
    fetch: async () => ({
      bytes: await apiGetBytes(profile.instanceUrl, profile.apiKey, contentPath),
    }),
  });
}

/**
 * Work package attachments. `attach` and `attachment-download` are
 * separate commands rather than flags of `wp attachments`: the download
 * target is an attachment id, not a work package id, the same split as
 * `wp comment` and `wp comment-edit`. Deleting is `attachment delete`
 * (tier `--yes`, ADR-0007): an attachment id needs no container, so the
 * delete lives in the container-independent `attachment` group.
 */
export function registerAttachmentCommands(
  wp: Command,
  runtime: AttachmentRuntime,
  helpers: WpHelpers,
): void {
  wp.addCommand(defineCollectionCommand(
    {
      name: "attachments",
      description: "List the attachments of one work package",
      path: (id) => `/api/v3/work_packages/${id}/attachments`,
      row: attachmentRow,
      columns: ATTACHMENT_COLUMNS,
      resolve: (getPage) => helpers.authorResolver(getPage, "author"),
    },
    helpers.collectionRuntime,
  ));

  wp.command("attach")
    .description("Upload a file as an attachment of one work package")
    .argument("<id>", "work package id")
    .argument("<path>", "file to upload")
    .option("--description <text>", "description stored with the attachment")
    .option("--name <fileName>", "file name to store instead of the file's own")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action((reference: string, path: string, options: UploadOptions) => {
      helpers.requireWpId(reference);
      return uploadAttachment(runtime, helpers, {
        path: `/api/v3/work_packages/${reference}/attachments`,
        listCommand: `op-cli wp attachments ${reference}`,
      }, path, options);
    });

  // Named after its target, like `comment-edit`: the argument is an
  // attachment id, never a work package id. Kept as an alias of
  // `attachment download` (maintainer decision Q3).
  downloadCommand(
    wp.command("attachment-download")
      .description("Download one attachment by id (alias of `attachment download`)"),
    runtime,
    helpers,
  );
}

/** Declares the download flags and action on `command`; both spellings share it. */
function downloadCommand(
  command: Command,
  runtime: AttachmentRuntime,
  helpers: WpHelpers,
): Command {
  return command
    .argument("<attachment-id>", "id of the attachment, as listed by `wp attachments`")
    .option("--output <path>", "file or directory to write; - writes to stdout (default: the attachment's file name)")
    .option("--force", "overwrite an existing file")
    .option("--json", "emit the saved file as a JSON record")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action((reference: string, options: DownloadOptions & { profile?: string; project?: string }) =>
      download(runtime, helpers, reference, options));
}

/** Container kinds by the collection segment of their href. */
const CONTAINER_KINDS: Record<string, string> = {
  work_packages: "work package",
  activities: "comment",
  meetings: "meeting",
  posts: "post",
  wiki_pages: "wiki page",
};

/**
 * What holds an attachment, read from its raw `container` link, e.g.
 * `work package 3334 (test)`; undefined when the link names none.
 */
function containerOf(body: unknown): string | undefined {
  const link = (body as { _links?: { container?: { href?: unknown; title?: unknown } } } | null)
    ?._links?.container;
  const match = typeof link?.href === "string"
    ? /\/api\/v3\/([a-z_]+)\/([^/]+)$/.exec(link.href)
    : null;
  if (match === null) {
    return undefined;
  }
  const [, segment = "", id = ""] = match;
  const kind = CONTAINER_KINDS[segment] ?? segment.replace(/_/g, " ").replace(/s$/, "");
  return typeof link?.title === "string" && link.title !== ""
    ? `${kind} ${id} (${link.title})`
    : `${kind} ${id}`;
}

/** The flags of a single-attachment read. */
interface RecordOptions {
  json?: boolean;
  fields?: string;
  profile?: string;
  project?: string;
}

/**
 * The container-independent `attachment` group (#85, maintainer decision
 * Q3): an attachment id names one attachment whatever holds it (a work
 * package, a comment, a meeting, a post, a wiki page), so `get`,
 * `download`, and `delete` need no container. `wp attachment-download`
 * stays as an alias of `attachment download`.
 */
export const registerAttachmentGroup: GroupRegistrar = (program, runtime, helpers) => {
  const group = program
    .command("attachment")
    .description("Inspect, download, and delete one attachment by id, on any container");

  group.command("get")
    .description("Show one attachment by id (see `wp attachments`)")
    .argument("<attachment-id>", "id of the attachment")
    .option("--json", "emit a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: RecordOptions) => {
      requireId(reference, "attachment");
      // A typo in --fields is refused before any traffic.
      helpers.selectedFields(options.fields, ATTACHMENT_RECORD_SHAPE);
      const profile = await helpers.openProfile(runtime, options);
      const body = await apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/attachments/${reference}`);
      helpers.renderRecord(runtime, options, attachmentRow(body));
    });

  downloadCommand(
    group.command("download").description("Download one attachment by id to a file or stdout"),
    runtime,
    helpers,
  );

  confirmationOptions(
    group.command("delete")
      .description("Delete one attachment by id after explicit confirmation")
      .argument("<attachment-id>", "id of the attachment"),
    "yes",
  )
    .option("--json", "emit the deleted attachment, as read before the deletion, as a flat JSON record")
    .option("--fields <list>", "comma-separated columns to show")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action(async (reference: string, options: RecordOptions & ConfirmationFlags) => {
      requireId(reference, "attachment");
      helpers.selectedFields(options.fields, ATTACHMENT_RECORD_SHAPE);
      const profile = await helpers.openProfile(runtime, options);
      const path = `/api/v3/attachments/${reference}`;
      // The only traffic without --yes: the read that names the file and
      // its container for the preview (ADR-0007).
      const body = await apiGet(profile.instanceUrl, profile.apiKey, path);
      const record = attachmentRow(body);
      const fileName = typeof record.fileName === "string" ? record.fileName : undefined;
      const container = containerOf(body);
      const size = typeof record.fileSize === "number" ? ` (${String(record.fileSize)} bytes)` : "";
      requireConfirmation(options, {
        command: "attachment delete",
        tier: "yes",
        target: `attachment ${reference}`,
        ...(fileName === undefined
          ? {}
          : { preview: `${fileName}${size}${container === undefined ? "" : ` on ${container}`}.` }),
      });
      const wording: WriteWording = {
        action: "delete",
        unknown: "whether the attachment was deleted is unknown",
        check: `run op-cli attachment get ${reference} before repeating the command.`,
      };
      const response = await unknownIfUnfinished(
        () => apiDeleteRaw(profile.instanceUrl, profile.apiKey, path),
        wording,
      );
      if (response.status < 200 || response.status >= 300) {
        throw writeFailure(response.status, response.body, wording);
      }
      if (options.json === true) {
        helpers.renderRecord(runtime, options, record, `attachment ${reference} was deleted`);
        return;
      }
      runtime.write(
        `Deleted attachment ${reference}`
          + (fileName === undefined ? "" : ` (${fileName})`)
          + (container === undefined ? "" : ` from ${container}`)
          + ".\n",
      );
    });
};
