import { Option, type Command } from "commander";

import { OpCliError } from "../core/errors.js";
import { requireFeatureBelow, type Feature } from "../core/feature.js";
import { apiGet, apiGetFile } from "../core/http.js";
import {
  refuseDownloadCombinations,
  saveDownload,
  type DownloadOptions,
} from "./attachments.js";
import type { WpHelpers, WpRegistrar, WpRuntime } from "./runtime.js";

/** The PDF export endpoint of API v3; older releases lack it. */
export const WORK_PACKAGE_PDF: Feature = { name: "Work package PDF export", edition: "community" };

type PdfTemplate = "attributes" | "contract" | "artefact";

interface PdfOptions extends DownloadOptions {
  template?: PdfTemplate;
  pageOrientation?: string;
  footerText?: string;
  headerTextRight?: string;
  footerTextCenter?: string;
  toc?: boolean;
  includeLifecycle?: boolean;
  includeBudget?: boolean;
  hyphenation?: boolean | string;
  profile?: string;
  project?: string;
}

/**
 * Each template-specific option, its API parameter, and the one template
 * that reads it (the spec: "Only used by the `<template>` template").
 */
const TEMPLATE_OPTIONS: ReadonlyArray<{
  readonly key: keyof PdfOptions;
  readonly flag: string;
  readonly param: string;
  readonly template: PdfTemplate;
}> = [
  { key: "pageOrientation", flag: "--page-orientation", param: "pageOrientation", template: "attributes" },
  { key: "footerText", flag: "--footer-text", param: "footerText", template: "attributes" },
  { key: "headerTextRight", flag: "--header-text-right", param: "headerTextRight", template: "contract" },
  { key: "footerTextCenter", flag: "--footer-text-center", param: "footerTextCenter", template: "contract" },
  { key: "toc", flag: "--toc", param: "toc", template: "artefact" },
  { key: "includeLifecycle", flag: "--include-lifecycle", param: "includeLifecycle", template: "artefact" },
  { key: "includeBudget", flag: "--include-budget", param: "includeBudget", template: "artefact" },
];

/**
 * The query string of the export. An option of another template than the
 * one named is refused; without --template the instance picks the type's
 * first enabled template, which only it knows, so nothing is refused.
 */
function pdfQuery(options: PdfOptions): string {
  const query = new URLSearchParams();
  if (options.template !== undefined) {
    query.set("template", options.template);
  }
  for (const option of TEMPLATE_OPTIONS) {
    const value = options[option.key];
    if (value === undefined || value === false) {
      continue;
    }
    if (options.template !== undefined && options.template !== option.template) {
      throw new OpCliError(
        "USAGE_ERROR",
        `${option.flag} is only used by the ${option.template} template, not ${options.template}.`,
        `drop ${option.flag} or pass --template ${option.template}.`,
      );
    }
    query.set(option.param, value === true ? "true" : String(value));
  }
  if (options.hyphenation !== undefined) {
    query.set("hyphenation", "true");
    if (typeof options.hyphenation === "string") {
      if (!/^[a-z]{2}$/i.test(options.hyphenation)) {
        throw new OpCliError(
          "USAGE_ERROR",
          `hyphenation language "${options.hyphenation}" is not an ISO 639-1 code.`,
          "pass a two-letter language code such as de or en, or --hyphenation alone.",
        );
      }
      query.set("hyphenationLanguage", options.hyphenation.toLowerCase());
    }
  }
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

async function exportPdf(
  runtime: WpRuntime,
  helpers: WpHelpers,
  reference: string,
  options: PdfOptions,
): Promise<void> {
  runtime.setJsonMode(options.json === true);
  helpers.requireWpId(reference);
  refuseDownloadCombinations(options);
  const path = `/api/v3/work_packages/${reference}/pdf${pdfQuery(options)}`;
  const profile = await helpers.openProfile(runtime, options);
  await saveDownload(runtime, options, {
    id: Number(reference),
    fallbackName: `wp-${reference}.pdf`,
    fetch: () => requireFeatureBelow(
      WORK_PACKAGE_PDF,
      path,
      () => apiGet(profile.instanceUrl, profile.apiKey, `/api/v3/work_packages/${reference}`),
      async () => {
        try {
          return await apiGetFile(profile.instanceUrl, profile.apiKey, path);
        } catch (error) {
          // A 400 names an option the work package's type does not allow
          // (a template not enabled for it): misuse, not an outage.
          if (error instanceof OpCliError && error.details?.status === 400) {
            throw new OpCliError(
              "USAGE_ERROR",
              error.message,
              "pick a template enabled for the work package's type, or drop --template.",
            );
          }
          throw error;
        }
      },
    ),
  });
}

/** `wp pdf`: the instance's PDF export of one work package, saved like a download. */
export const registerWpPdfCommand: WpRegistrar = (
  wp: Command,
  runtime: WpRuntime,
  helpers: WpHelpers,
) => {
  wp.command("pdf")
    .description("Export one work package as a PDF file")
    .argument("<id>", "work package id")
    .option("--output <path>", "file or directory to write; - writes to stdout (default: the name the instance gives, else wp-<id>.pdf)")
    .option("--force", "overwrite an existing file")
    .addOption(new Option("--template <name>", "template to render (default: the first enabled for the type)")
      .choices(["attributes", "contract", "artefact"]))
    .addOption(new Option("--page-orientation <orientation>", "page orientation (attributes template)")
      .choices(["portrait", "landscape"]))
    .option("--footer-text <text>", "footer text on every page (attributes template)")
    .option("--header-text-right <text>", "text on the right of the header (contract template)")
    .option("--footer-text-center <text>", "text in the center of the footer (contract template)")
    .option("--toc", "render a table of contents (artefact template)")
    .option("--include-lifecycle", "render the project phases (artefact template)")
    .option("--include-budget", "render the project budgets (artefact template)")
    .option("--hyphenation [language]", "hyphenate long text; optionally the ISO 639-1 language of the rules")
    .option("--json", "emit the saved file as a JSON record")
    .option("--profile <name>", "use this profile for this command only")
    .option("--project <name-or-id>", "override the profile default project")
    .action((reference: string, options: PdfOptions) =>
      exportPdf(runtime, helpers, reference, options));
};
