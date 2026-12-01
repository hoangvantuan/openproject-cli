import type { StoredMember } from "../context/metadata.js";
import { isIdForm, matchByName, rankByCloseness } from "../context/resolve.js";
import { OpCliError } from "./errors.js";

export interface MentionUser {
  readonly id: number;
  readonly name: string;
}

export interface MentionResolver {
  readonly resolveMe: () => Promise<MentionUser>;
  readonly loadMembers: () => Promise<ReadonlyArray<StoredMember>>;
  readonly refreshMembers: () => Promise<ReadonlyArray<StoredMember>>;
}

type Segment =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "mention"; readonly raw: string };

interface Fence {
  readonly char: "`" | "~";
  readonly length: number;
}

function openingFence(line: string): Fence | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (match === null) {
    return undefined;
  }
  const marker = match[1] as string;
  const info = match[2] as string;
  const char = marker[0] as "`" | "~";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) {
    return undefined;
  }
  return { char, length: marker.length };
}

function isClosingFence(line: string, fence: Fence): boolean {
  const trimmed = line.replace(/^ {0,3}/, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.char) {
    count += 1;
  }
  if (count < fence.length) {
    return false;
  }
  return /^[ \t]*\r?$/.test(trimmed.slice(count));
}

function lineEnd(text: string, start: number): number {
  const nl = text.indexOf("\n", start);
  return nl === -1 ? text.length : nl;
}

function countRun(text: string, start: number, char: string): number {
  let i = start;
  while (i < text.length && text[i] === char) {
    i += 1;
  }
  return i - start;
}

/**
 * Find the index just past a matching closing run of exact length `ticks`
 * within the same paragraph (CommonMark inline code spans never cross a
 * blank line).
 */
function findClosingBackticks(text: string, from: number, ticks: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "\n") {
      const nextEnd = lineEnd(text, i + 1);
      if (/^[ \t]*\r?$/.test(text.slice(i + 1, nextEnd))) {
        return -1;
      }
      i += 1;
      continue;
    }
    if (text[i] === "`") {
      const run = countRun(text, i, "`");
      if (run === ticks) {
        return i + run;
      }
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** Find the closing `}` on the same line as an opening `@{`, or -1. */
function findClosingBraceOnLine(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "}") {
      return i;
    }
    if (ch === "\n") {
      return -1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Split markdown into literal text and `@{...}` mention tokens, skipping
 * fenced code blocks and inline code spans and unescaping `\@{...}` outside
 * code.
 */
function scanMarkdown(text: string): Array<Segment> {
  const segments: Array<Segment> = [];
  let literalStart = 0;
  let i = 0;
  let activeFence: Fence | undefined;

  const flush = (end: number): void => {
    if (end > literalStart) {
      segments.push({ kind: "text", value: text.slice(literalStart, end) });
    }
  };

  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart) {
      const end = lineEnd(text, i);
      const line = text.slice(i, end);
      if (activeFence !== undefined) {
        if (isClosingFence(line, activeFence)) {
          activeFence = undefined;
        }
        i = end < text.length ? end + 1 : end;
        continue;
      }
      const opened = openingFence(line);
      if (opened !== undefined) {
        activeFence = opened;
        i = end < text.length ? end + 1 : end;
        continue;
      }
    }

    if (text[i] === "\\") {
      const next = text[i + 1];
      // Pair escaped backslashes and escaped backticks so `\\@{...}` resolves
      // the mention and `` \` `` does not open a fake inline code span.
      if (next === "\\" || next === "`") {
        i += 2;
        continue;
      }
      if (next === "@" && text[i + 2] === "{") {
        const close = findClosingBraceOnLine(text, i + 3);
        if (close !== -1) {
          flush(i);
          segments.push({ kind: "text", value: text.slice(i + 1, close + 1) });
          i = close + 1;
          literalStart = i;
          continue;
        }
      }
    }

    if (text[i] === "`") {
      const ticks = countRun(text, i, "`");
      const closed = findClosingBackticks(text, i + ticks, ticks);
      i = closed === -1 ? i + ticks : closed;
      continue;
    }

    if (text[i] === "@" && text[i + 1] === "{") {
      const close = findClosingBraceOnLine(text, i + 2);
      if (close !== -1) {
        flush(i);
        segments.push({ kind: "mention", raw: text.slice(i + 2, close) });
        i = close + 1;
        literalStart = i;
        continue;
      }
    }

    i += 1;
  }

  flush(text.length);
  return segments;
}

function assertNonEmptyMentions(segments: ReadonlyArray<Segment>): void {
  for (const segment of segments) {
    if (segment.kind === "mention" && segment.raw.trim() === "") {
      throw new OpCliError(
        "USAGE_ERROR",
        `mention "@{${segment.raw}}" is empty.`,
        "give a user or group name, numeric id, or me inside @{...}.",
      );
    }
  }
}

/**
 * Validate mention syntax locally (rejecting empty `@{}` tokens outside code)
 * before a command makes any network request.
 */
export function validateMentionSyntax(text: string): void {
  if (!text.includes("@{")) {
    return;
  }
  assertNonEmptyMentions(scanMarkdown(text));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderMention(id: number, type: "user" | "group", name: string): string {
  const label = `@${escapeHtml(name)}`;
  return `<mention class="mention" data-id="${String(id)}" data-type="${type}" data-text="${label}">${label}</mention>`;
}

function renderMember(raw: string, member: StoredMember): string {
  if (member.type === "Placeholder") {
    throw new OpCliError(
      "USAGE_ERROR",
      `mention "${raw}" is a placeholder user and cannot be mentioned.`,
      "mention a User or Group member instead.",
    );
  }
  return renderMention(member.user_id, member.type === "Group" ? "group" : "user", member.name);
}

function missingNameError(raw: string, members: ReadonlyArray<StoredMember>): OpCliError {
  const names = members
    .filter((member) => member.type !== "Placeholder")
    .map((member) => member.name);
  const hint = "run op-cli meta refresh if the instance changed recently.";
  if (names.length === 0) {
    return new OpCliError(
      "USAGE_ERROR",
      `mention "${raw}" not found; no user or group member is available to match.`,
      hint,
    );
  }
  return new OpCliError(
    "USAGE_ERROR",
    `mention "${raw}" not found. Valid values, closest first: ${rankByCloseness(raw, names).join(", ")}.`,
    hint,
  );
}

export async function resolveMentions(
  text: string,
  resolver: MentionResolver,
): Promise<string> {
  if (!text.includes("@{")) {
    return text;
  }
  const segments = scanMarkdown(text);
  assertNonEmptyMentions(segments);

  const hasMentions = segments.some((segment) => segment.kind === "mention");
  if (!hasMentions) {
    return segments.map((segment) => (segment.kind === "text" ? segment.value : "")).join("");
  }

  let me: MentionUser | undefined;
  let members: ReadonlyArray<StoredMember> | undefined;
  let refreshed = false;

  const getMe = async (): Promise<MentionUser> => {
    me ??= await resolver.resolveMe();
    return me;
  };

  const getMembers = async (): Promise<ReadonlyArray<StoredMember>> => {
    members ??= await resolver.loadMembers();
    return members;
  };

  const lookupWithRefresh = async <T>(
    probe: (list: ReadonlyArray<StoredMember>) => T,
    isMiss: (result: T) => boolean,
  ): Promise<{ readonly result: T; readonly list: ReadonlyArray<StoredMember> }> => {
    let list = await getMembers();
    let result = probe(list);
    if (isMiss(result) && !refreshed) {
      refreshed = true;
      members = await resolver.refreshMembers();
      list = members;
      result = probe(list);
    }
    return { result, list };
  };

  const parts: Array<string> = [];
  for (const segment of segments) {
    if (segment.kind === "text") {
      parts.push(segment.value);
      continue;
    }
    const raw = segment.raw;
    if (raw.toLowerCase() === "me") {
      const current = await getMe();
      parts.push(renderMention(current.id, "user", current.name));
    } else if (isIdForm(raw)) {
      const targetId = Number(raw);
      const { result: found } = await lookupWithRefresh(
        (list) => list.find((member) => member.user_id === targetId),
        (entry) => entry === undefined,
      );
      if (found === undefined) {
        throw new OpCliError(
          "USAGE_ERROR",
          `mention "${raw}" not found in project members.`,
          "check the user or group id, or run op-cli meta refresh if the project changed recently.",
        );
      }
      parts.push(renderMember(raw, found));
    } else {
      const { result: match, list } = await lookupWithRefresh(
        (items) => matchByName(
          raw,
          items.map((member) => ({ name: member.name, owner: member.type, value: member.user_id })),
        ),
        (candidate) => candidate.kind === "missing",
      );
      if (match.kind === "ambiguous") {
        const listed = match.candidates
          .map((candidate) => `${String(candidate.value)} (${candidate.owner})`)
          .join(", ");
        throw new OpCliError(
          "USAGE_ERROR",
          `mention "${raw}" is ambiguous. Candidates: ${listed}.`,
          "repeat the mention using the explicit numeric id of one candidate.",
        );
      }
      if (match.kind === "missing") {
        throw missingNameError(raw, list);
      }
      const found = list.find((member) => member.user_id === match.entry.value);
      if (found === undefined) {
        throw missingNameError(raw, list);
      }
      parts.push(renderMember(raw, found));
    }
  }
  return parts.join("");
}
