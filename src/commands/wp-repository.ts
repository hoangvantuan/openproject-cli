import type { Command } from "commander";

import {
  defineCollectionCommand,
  type CollectionColumn,
  type CollectionRuntime,
} from "../core/define.js";
import { requireFeatureBelow, type Feature } from "../core/feature.js";
import { flattenHalRecord, formattableRaw } from "../core/hal.js";
import type { WpHelpers, WpRegistrar, WpRuntime } from "./runtime.js";

/**
 * The code-hosting integration behind the repository_* collections of a
 * work package (branches, commits, issues, merge requests on GitHub or
 * GitLab). A project module; older releases lack the endpoints.
 */
export const REPOSITORY_INTEGRATION: Feature = {
  name: "GitHub/GitLab integration",
  edition: "community",
  module: true,
};

const REVISION_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "IDENTIFIER", field: "formattedIdentifier" },
  { title: "AUTHOR", field: "authorName" },
  { title: "MESSAGE", field: "summary" },
  { title: "CREATED", field: "createdAt" },
];

const BRANCH_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "NAME", field: "name" },
  { title: "PROJECT", field: "projectName" },
  { title: "URL", field: "webUrl" },
  { title: "UPDATED", field: "updatedAt" },
];

const COMMIT_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "SHA", field: "sha" },
  { title: "MESSAGE", field: "summary" },
  { title: "AUTHOR", field: "authorName" },
  { title: "AUTHORED", field: "authoredAt" },
];

const TICKET_COLUMNS: ReadonlyArray<CollectionColumn> = [
  { title: "ID", field: "id" },
  { title: "DISPLAY ID", field: "displayId" },
  { title: "TITLE", field: "title" },
  { title: "STATE", field: "state" },
  { title: "PROJECT", field: "projectName" },
  { title: "URL", field: "webUrl" },
];

/**
 * The flat record with each Formattable reduced to its text (like an
 * attachment's description). A commit message also gets `summary`, its
 * first line, which is what a one-line table cell can show.
 */
function textRow(element: unknown): Record<string, unknown> {
  const record = flattenHalRecord(element);
  for (const key of ["message", "description"]) {
    if (key in record) {
      record[key] = formattableRaw(record[key]);
    }
  }
  if (typeof record.message === "string") {
    record.summary = record.message.split(/\r?\n/, 1)[0] ?? "";
  }
  return record;
}

const REPOSITORY_PATH = /^\/api\/v3\/work_packages\/(\d+)\/repository_[a-z_]+/;

/**
 * The listing runtime with the feature check folded into its reads: a
 * 404 on a work package's repository collection reads the work package
 * to tell a missing integration (FEATURE_UNAVAILABLE) from a missing
 * work package (NOT_FOUND). Every other read passes through untouched.
 */
function repositoryRuntime(base: CollectionRuntime): CollectionRuntime {
  return {
    ...base,
    connect: async (options) => {
      const getPage = await base.connect(options);
      return (path) => {
        const match = REPOSITORY_PATH.exec(path);
        if (match === null) {
          return getPage(path);
        }
        return requireFeatureBelow(
          REPOSITORY_INTEGRATION,
          path,
          () => getPage(`/api/v3/work_packages/${match[1] ?? ""}`),
          () => getPage(path),
        );
      };
    },
  };
}

/** `wp revisions` and the four `wp repository-*` listings. */
export const registerWpRepositoryCommands: WpRegistrar = (
  wp: Command,
  _runtime: WpRuntime,
  helpers: WpHelpers,
) => {
  // Revisions come from the project's own repository (Subversion or
  // Git); the endpoint is old and answers an empty list without one.
  wp.addCommand(defineCollectionCommand(
    {
      name: "revisions",
      description: "List the repository revisions linked to one work package",
      path: (id) => `/api/v3/work_packages/${id}/revisions`,
      row: textRow,
      columns: REVISION_COLUMNS,
    },
    helpers.collectionRuntime,
  ));

  const runtime = repositoryRuntime(helpers.collectionRuntime);
  const listings: ReadonlyArray<{
    readonly name: string;
    readonly what: string;
    readonly segment: string;
    readonly columns: ReadonlyArray<CollectionColumn>;
  }> = [
    { name: "repository-branches", what: "branches", segment: "repository_branches", columns: BRANCH_COLUMNS },
    { name: "repository-commits", what: "commits", segment: "repository_commits", columns: COMMIT_COLUMNS },
    { name: "repository-issues", what: "issues", segment: "repository_issues", columns: TICKET_COLUMNS },
    {
      name: "repository-merge-requests",
      what: "merge requests",
      segment: "repository_merge_requests",
      columns: TICKET_COLUMNS,
    },
  ];
  for (const listing of listings) {
    wp.addCommand(defineCollectionCommand(
      {
        name: listing.name,
        description: `List the GitHub/GitLab ${listing.what} linked to one work package`,
        path: (id) => `/api/v3/work_packages/${id}/${listing.segment}`,
        row: textRow,
        columns: listing.columns,
      },
      runtime,
    ));
  }
};
