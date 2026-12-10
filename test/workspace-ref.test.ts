import { describe, expect, test } from "vitest";

import { OpCliError } from "../src/core/errors.js";
import { resolveWorkspaceRef } from "../src/context/projectref.js";

// The W6 seam for `op-cli portfolio` and `op-cli program` (#112): one
// resolver, a kind parameter. No command uses it yet, so it is tested
// over a fake page getter. Element shapes follow the live portfolio
// (list_projects capture 2026-12-10, see project-portfolio.test.ts),
// scrubbed; the program copies it (no program exists on the instance).
// Live facts (design §5.2): /api/v3/portfolios/{project id} answers 404,
// /api/v3/workspaces/{id} returns any kind.

type GetPage = (path: string) => Promise<unknown>;

const PORTFOLIO = {
  _type: "Portfolio",
  id: 74,
  identifier: "demo-portfolio",
  name: "Demo portfolio",
  active: true,
  _links: { self: { href: "/api/v3/portfolios/74", title: "Demo portfolio" } },
};
const OTHER_PORTFOLIO = { ...PORTFOLIO, id: 76, identifier: "demo-portfolio-2", name: "Demo portfolio" };
const PROGRAM = { ...PORTFOLIO, _type: "Program", id: 75, identifier: "demo-program", name: "Demo program" };
const PROJECT = {
  _type: "Project",
  id: 21,
  identifier: "demo-project-1",
  name: "Demo project 1",
  _links: { self: { href: "/api/v3/projects/21", title: "Demo project 1" } },
};

const PORTFOLIOS_PAGE = "/api/v3/portfolios?pageSize=100";
const PROGRAMS_PAGE = "/api/v3/programs?pageSize=100";

function collection(elements: ReadonlyArray<unknown>): Record<string, unknown> {
  return { _type: "Collection", total: elements.length, count: elements.length, _embedded: { elements } };
}

/** A getter answering only the listed paths; anything else is a 404. */
function pages(answers: Record<string, unknown>): { getPage: GetPage; seen: Array<string> } {
  const seen: Array<string> = [];
  return {
    seen,
    getPage: (path) => {
      seen.push(path);
      return path in answers
        ? Promise.resolve(answers[path])
        : Promise.reject(new OpCliError("NOT_FOUND"));
    },
  };
}

describe("resolveWorkspaceRef", () => {
  test("an id reads the portfolio, with no walk", async () => {
    const { getPage, seen } = pages({ "/api/v3/portfolios/74": PORTFOLIO });
    expect(await resolveWorkspaceRef(getPage, "74", "portfolio")).toMatchObject({
      id: 74, identifier: "demo-portfolio", name: "Demo portfolio",
    });
    expect(seen).toEqual(["/api/v3/portfolios/74"]);
  });

  test("an identifier or exact name resolves over the kind's own collection", async () => {
    const { getPage, seen } = pages({ [PROGRAMS_PAGE]: collection([PROGRAM]) });
    expect(await resolveWorkspaceRef(getPage, "demo-program", "program")).toMatchObject({ id: 75 });
    expect(await resolveWorkspaceRef(getPage, "Demo program", "program")).toMatchObject({ id: 75 });
    expect(seen).toEqual([PROGRAMS_PAGE, PROGRAMS_PAGE]);
  });

  test("a project id is refused with the command that reads it", async () => {
    const { getPage, seen } = pages({ "/api/v3/workspaces/21": PROJECT });
    await expect(resolveWorkspaceRef(getPage, "21", "portfolio")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: "21 is a project, not a portfolio.",
      hint: "use op-cli project get 21.",
    });
    expect(seen).toEqual(["/api/v3/portfolios/21", "/api/v3/workspaces/21"]);
  });

  test("a program id given as a portfolio points to op-cli program", async () => {
    const { getPage } = pages({ "/api/v3/workspaces/75": PROGRAM });
    await expect(resolveWorkspaceRef(getPage, "75", "portfolio")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: "75 is a program, not a portfolio.",
      hint: "use op-cli program get 75.",
    });
  });

  test("an id nothing answers for is NOT_FOUND naming the kind", async () => {
    const { getPage } = pages({});
    await expect(resolveWorkspaceRef(getPage, "99", "program")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'program "99" not found.',
      hint: "check the id; op-cli program list shows the visible programs.",
    });
  });

  test("a missing name lists the closest names of that kind", async () => {
    const { getPage } = pages({ [PORTFOLIOS_PAGE]: collection([PORTFOLIO]) });
    await expect(resolveWorkspaceRef(getPage, "demo-portfolo", "portfolio")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'portfolio "demo-portfolo" not found.',
      hint: expect.stringContaining("demo-portfolio") as unknown as string,
    });
  });

  test("a name two portfolios share is ambiguous, listed by id", async () => {
    const { getPage } = pages({ [PORTFOLIOS_PAGE]: collection([PORTFOLIO, OTHER_PORTFOLIO]) });
    await expect(resolveWorkspaceRef(getPage, "Demo portfolio", "portfolio")).rejects.toMatchObject({
      code: "USAGE_ERROR",
      message: 'portfolio "Demo portfolio" is ambiguous. Candidates: 74 (Demo portfolio), 76 (Demo portfolio).',
    });
  });

  test("a 404 on the kind's collection is FEATURE_UNAVAILABLE (Enterprise only)", async () => {
    const { getPage } = pages({});
    await expect(resolveWorkspaceRef(getPage, "demo-portfolio", "portfolio")).rejects.toMatchObject({
      code: "FEATURE_UNAVAILABLE",
      message: "The instance does not offer Portfolios: /api/v3/portfolios answered 404.",
      hint: "Portfolios is Enterprise only; it needs an active OpenProject Enterprise token.",
    });
  });
});
