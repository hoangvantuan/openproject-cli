import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { run } from "../src/run.js";

const INSTANCE_URL = "https://openproject.example";

let root: string;
let env: Record<string, string>;
let mockAgent: MockAgent;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "op-cli-file-links-"));
  const configDir = join(root, "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({ default_profile: "default", profiles: { default: { url: INSTANCE_URL } } }),
  );
  await writeFile(
    join(configDir, "credentials.json"),
    JSON.stringify({ default: { api_key: "secret-key" } }),
    { mode: 0o600 },
  );
  env = { OP_CLI_CONFIG_DIR: configDir, OP_CLI_CACHE_DIR: join(root, "cache") };
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(new Agent());
  await rm(root, { recursive: true, force: true });
});

// fixture: spec-example (get_file_link). The test instance has no file
// storage, so no file link can be captured live.
const FILE_LINK = {
  id: 1337,
  _type: "FileLink",
  createdAt: "2021-12-20T13:37:00.211Z",
  updatedAt: "2021-12-20T13:37:00.211Z",
  originData: {
    id: "5503",
    name: "logo.png",
    mimeType: "image/png",
    size: 16042,
    createdAt: "2021-12-19T09:42:10.170Z",
    lastModifiedAt: "2021-12-20T14:00:13.987Z",
    createdByName: "Luke Skywalker",
    lastModifiedByName: "Anakin Skywalker",
  },
  _embedded: {
    storage: {
      id: 1337,
      _type: "Storage",
      name: "It's no moon",
      _links: { self: { href: "/api/v3/storages/1337", title: "It's no moon" } },
    },
    container: { _type: "WorkPackage", id: 1528, subject: "Develop API" },
  },
  _links: {
    self: { href: "/api/v3/work_package/17/file_links/1337" },
    storage: { href: "/api/v3/storage/42", title: "It's no moon" },
    container: { href: "/api/v3/work_package/17", title: "Develop API" },
    creator: { href: "/api/v3/users/33", title: "Obi-Wan Kenobi" },
    delete: { href: "/api/v3/work_package/17/file_links/1337" },
    status: { href: "urn:openproject-org:api:v3:file-links:permission:ViewAllowed", title: "View allowed" },
    originOpen: { href: "https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=1" },
    staticOriginOpen: { href: "/api/v3/file_links/1337/open" },
    originOpenLocation: { href: "https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=0" },
    staticOriginOpenLocation: { href: "/api/v3/file_links/1337/open?location=true" },
    staticOriginDownload: { href: "/api/v3/file_links/1337/download" },
  },
};

// fixture: spec-example (list_work_package_file_links); the spec's second,
// shortened element is left out, and total/count follow.
const FILE_LINK_LIST = {
  _type: "Collection",
  total: 1,
  count: 1,
  pageSize: 30,
  offset: 1,
  _links: {
    self: { href: "/api/v3/work_packages/42/file_links" },
    jumpTo: { href: "/api/v3/work_packages/42/file_links?offset=%7Boffset%7D&pageSize=30", templated: true },
    changeSize: { href: "/api/v3/work_packages/42/file_links?offset=1&pageSize=%7Bsize%7D", templated: true },
  },
  _embedded: {
    elements: [{
      id: 1337,
      _type: "FileLink",
      createdAt: "2021-12-20T13:37:00.211Z",
      updatedAt: "2021-12-20T13:37:00.211Z",
      originData: FILE_LINK.originData,
      _links: {
        self: { href: "/api/v3/work_package/17/file_links/1337", title: "file link" },
        storage: { href: "/api/v3/storage/42", title: "storage" },
        container: { href: "/api/v3/work_package/17", title: "work package" },
        creator: { href: "/api/v3/users/33", title: "Obi-Wan Kenobi" },
        delete: { href: "/api/v3/work_package/17/file_links/1337", method: "delete" },
        originOpen: { href: "https://nextcloud.deathstar.rocks/index.php/f?fileid=5503" },
        staticOriginOpen: { href: "/api/v3/work_package/17/file_links/1337/open" },
      },
    }],
  },
};

const EMPTY_LIST = { ...FILE_LINK_LIST, total: 0, count: 0, _embedded: { elements: [] } };

// fixture: spec-example (list_storages, StoragesSimpleCollectionModel; trimmed
// to the attributes resolution reads, single page)
const STORAGES = {
  _type: "Collection",
  count: 2,
  total: 2,
  offset: 1,
  pageSize: 20,
  _embedded: {
    elements: [
      {
        id: 1337,
        _type: "Storage",
        name: "It's no moon",
        _links: { self: { href: "/api/v3/storages/1337", title: "It's no moon" } },
      },
      {
        id: 1338,
        _type: "Storage",
        name: "EmpireSharepoint",
        _links: { self: { href: "/api/v3/storages/1338", title: "EmpireSharepoint" } },
      },
    ],
  },
  _links: { self: { href: "/api/v3/storages?filters=%5B%5D&offset=1&pageSize=20" } },
};

// fixture: live-capture 2026-12-10 (get_work_package, 404)
const WP_NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The work package you are looking for cannot be found or has been deleted.",
};

const NOT_FOUND = {
  _type: "Error",
  errorIdentifier: "urn:openproject-org:api:v3:errors:NotFound",
  message: "The requested resource could not be found.",
};

const storageFilter = (id: string): string =>
  `?filters=${encodeURIComponent(JSON.stringify([{ storage: { operator: "=", values: [id] } }]))}`;

interface Route {
  readonly method: string;
  readonly path: string;
  readonly status?: number;
  readonly body?: unknown;
  readonly location?: string;
}

/** Installs the routes and returns every request seen. */
function installApi(routes: ReadonlyArray<Route>): Array<string> {
  const seen: Array<string> = [];
  const pool = mockAgent.get(INSTANCE_URL);
  for (const route of routes) {
    pool.intercept({ path: route.path, method: route.method }).reply(() => {
      seen.push(`${route.method} ${route.path}`);
      return {
        statusCode: route.status ?? 200,
        data: route.body === undefined ? "" : JSON.stringify(route.body),
        ...(route.location === undefined ? {} : { responseOptions: { headers: { location: route.location } } }),
      };
    });
  }
  return seen;
}

describe("wp file-links", () => {
  test("lists id, name, MIME type, storage and creation time of each file link", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/work_packages/42/file_links", body: FILE_LINK_LIST }]);

    const result = await run(["wp", "file-links", "42"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["ID", "NAME", "MIME", "STORAGE", "CREATED", "1337", "logo.png", "image/png", "storage", "2021-12-20T13:37:00.211Z"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(seen).toEqual(["GET /api/v3/work_packages/42/file_links"]);
  });

  test("--json emits the flat records with the file's name and MIME type; --fields projects them", async () => {
    installApi([{ method: "GET", path: "/api/v3/work_packages/42/file_links", body: FILE_LINK_LIST }]);

    const all = await run(["wp", "file-links", "42", "--json"], env, {});
    expect(all.exitCode).toBe(0);
    const [row] = JSON.parse(all.stdout) as Array<Record<string, unknown>>;
    expect(row).toMatchObject({
      id: 1337,
      name: "logo.png",
      mimeType: "image/png",
      originData: { id: "5503", size: 16042 },
      storage: { id: 42, name: "storage" },
      container: { id: 17, name: "work package" },
      creator: { id: 33, name: "Obi-Wan Kenobi" },
    });
    expect(row).not.toHaveProperty("delete");

    installApi([{ method: "GET", path: "/api/v3/work_packages/42/file_links", body: FILE_LINK_LIST }]);
    const picked = await run(["wp", "file-links", "42", "--json", "--fields", "id,name,storage"], env, {});
    expect(JSON.parse(picked.stdout)).toEqual([{ id: 1337, name: "logo.png", storage: { id: 42, name: "storage" } }]);
  });

  test("an empty list prints the header only and exits 0", async () => {
    installApi([{ method: "GET", path: "/api/v3/work_packages/42/file_links", body: EMPTY_LIST }]);

    const table = await run(["wp", "file-links", "42"], env, {});
    expect(table.exitCode).toBe(0);
    expect(table.stdout).toContain("NAME");

    installApi([{ method: "GET", path: "/api/v3/work_packages/42/file_links", body: EMPTY_LIST }]);
    const json = await run(["wp", "file-links", "42", "--json"], env, {});
    expect(json.stdout).toBe("[]\n");
  });

  test("follows the next page the instance links", async () => {
    const firstPage = {
      ...FILE_LINK_LIST,
      total: 2,
      _links: { ...FILE_LINK_LIST._links, nextByOffset: { href: "/api/v3/work_packages/42/file_links?offset=2&pageSize=1" } },
    };
    const secondPage = {
      ...FILE_LINK_LIST,
      total: 2,
      _embedded: { elements: [{ ...FILE_LINK_LIST._embedded.elements[0], id: 1338 }] },
    };
    const seen = installApi([
      { method: "GET", path: "/api/v3/work_packages/42/file_links", body: firstPage },
      { method: "GET", path: "/api/v3/work_packages/42/file_links?offset=2&pageSize=1", body: secondPage },
    ]);

    const result = await run(["wp", "file-links", "42", "--json", "--fields", "id"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 1337 }, { id: 1338 }]);
    expect(seen).toHaveLength(2);
  });

  test("--storage with a visible storage id filters by that storage", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/storages", body: STORAGES },
      { method: "GET", path: `/api/v3/work_packages/42/file_links${storageFilter("1337")}`, body: FILE_LINK_LIST },
    ]);

    const result = await run(["wp", "file-links", "42", "--storage", "1337", "--json", "--fields", "id"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 1337 }]);
    expect(seen).toEqual([
      "GET /api/v3/storages",
      `GET /api/v3/work_packages/42/file_links${storageFilter("1337")}`,
    ]);
  });

  // The instance answers an unknown storage id in the filter with a bare
  // "filters is malformed" 400 (live 2026-12-10), so the id is checked first.
  test("an unknown storage id is a USAGE_ERROR, with no file-link read", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/storages", body: STORAGES }]);

    const result = await run(["wp", "file-links", "42", "--storage", "1"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('storage "1" not found. Valid values, closest first:');
    expect(seen).toEqual(["GET /api/v3/storages"]);
  });

  test("--storage with a name resolves it to the storage id first", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/storages", body: STORAGES },
      { method: "GET", path: `/api/v3/work_packages/42/file_links${storageFilter("1338")}`, body: EMPTY_LIST },
    ]);

    const result = await run(["wp", "file-links", "42", "--storage", "EmpireSharepoint", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("[]\n");
    expect(seen).toEqual([
      "GET /api/v3/storages",
      `GET /api/v3/work_packages/42/file_links${storageFilter("1338")}`,
    ]);
  });

  test("an unknown storage name is a USAGE_ERROR naming the closest storages, with no file-link read", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/storages", body: STORAGES }]);

    const result = await run(["wp", "file-links", "42", "--storage", "EmpireSharpoint"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('storage "EmpireSharpoint" not found. Valid values, closest first: EmpireSharepoint, It\'s no moon.');
    expect(seen).toEqual(["GET /api/v3/storages"]);
  });

  test("a storage name with no visible storage says so", async () => {
    installApi([{ method: "GET", path: "/api/v3/storages", body: { ...STORAGES, total: 0, count: 0, _embedded: { elements: [] } } }]);

    const result = await run(["wp", "file-links", "42", "--storage", "Nextcloud"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('storage "Nextcloud" not found; no storage is visible to you.');
  });

  test("a missing work package stays NOT_FOUND", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/work_packages/99999999/file_links", status: 404, body: WP_NOT_FOUND },
      { method: "GET", path: "/api/v3/work_packages/99999999", status: 404, body: WP_NOT_FOUND },
    ]);

    const result = await run(["wp", "file-links", "99999999"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("NOT_FOUND");
    expect(result.stderr).toContain("work package 99999999 does not exist");
    expect(seen).toEqual([
      "GET /api/v3/work_packages/99999999/file_links",
      "GET /api/v3/work_packages/99999999",
    ]);
  });

  test("a 404 below an existing work package is FEATURE_UNAVAILABLE for file storages", async () => {
    installApi([
      { method: "GET", path: "/api/v3/work_packages/42/file_links", status: 404, body: NOT_FOUND },
      { method: "GET", path: "/api/v3/work_packages/42", body: { _type: "WorkPackage", id: 42, subject: "test" } },
    ]);

    const result = await run(["wp", "file-links", "42"], env, {});

    expect(result.exitCode).toBe(9);
    expect(result.stderr).toContain("FEATURE_UNAVAILABLE");
    expect(result.stderr).toContain("File storages");
    expect(result.stderr).toContain("enable the File storages module");
  });

  test("an unknown --fields column and a non-numeric id are refused before any traffic", async () => {
    const badField = await run(["wp", "file-links", "42", "--fields", "nope"], env, {});
    const badId = await run(["wp", "file-links", "abc"], env, {});

    expect(badField.exitCode).toBe(1);
    expect(badField.stderr).toContain('field "nope" is not a column');
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toContain('work package "abc" is not an id');
  });
});

describe("wp file-link-get", () => {
  test("shows one file link as a FIELD/VALUE table", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/file_links/1337", body: FILE_LINK }]);

    const result = await run(["wp", "file-link-get", "1337"], env, {});

    expect(result.exitCode).toBe(0);
    for (const cell of ["FIELD", "VALUE", "logo.png", "image/png", "It's no moon", "Develop API", "View allowed"]) {
      expect(result.stdout).toContain(cell);
    }
    expect(seen).toEqual(["GET /api/v3/file_links/1337"]);
  });

  test("--json emits the flat record; --fields projects it", async () => {
    installApi([{ method: "GET", path: "/api/v3/file_links/1337", body: FILE_LINK }]);

    const result = await run(["wp", "file-link-get", "1337", "--json", "--fields", "id,name,container,status"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1337,
      name: "logo.png",
      container: { id: 17, name: "Develop API" },
      status: { id: null, name: "View allowed" },
    });
  });

  test("a missing file link is NOT_FOUND", async () => {
    installApi([{ method: "GET", path: "/api/v3/file_links/9", status: 404, body: NOT_FOUND }]);

    const result = await run(["wp", "file-link-get", "9"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("file link 9 does not exist or is not visible to you");
  });

  test("a non-numeric id is refused before any traffic", async () => {
    const result = await run(["wp", "file-link-get", "logo.png"], env, {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('file link "logo.png" is not an id');
  });
});

describe("wp file-link-url", () => {
  test("prints the storage URL the open redirect names, without following it", async () => {
    const seen = installApi([{
      method: "GET",
      path: "/api/v3/file_links/1337/open",
      status: 303,
      location: "https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=1",
    }]);

    const result = await run(["wp", "file-link-url", "1337"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=1\n");
    expect(seen).toEqual(["GET /api/v3/file_links/1337/open"]);
  });

  test("--location asks for the containing folder; --json names the kind", async () => {
    installApi([{
      method: "GET",
      path: "/api/v3/file_links/1337/open?location=true",
      status: 303,
      location: "https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=0",
    }]);

    const result = await run(["wp", "file-link-url", "1337", "--location", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1337,
      url: "https://nextcloud.deathstar.rocks/index.php/f/5503?openfile=0",
      kind: "location",
    });
  });

  test("--download asks for a fresh download URL", async () => {
    installApi([{
      method: "GET",
      path: "/api/v3/file_links/1337/download",
      status: 303,
      location: "https://nextcloud.deathstar.rocks/download/5503",
    }]);

    const result = await run(["wp", "file-link-url", "1337", "--download", "--json"], env, {});

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      id: 1337,
      url: "https://nextcloud.deathstar.rocks/download/5503",
      kind: "download",
    });
  });

  test("--location with --download, and a non-numeric id, are refused before any traffic", async () => {
    const both = await run(["wp", "file-link-url", "1337", "--location", "--download"], env, {});
    const badId = await run(["wp", "file-link-url", "x"], env, {});

    expect(both.exitCode).toBe(1);
    expect(both.stderr).toContain("--location and --download");
    expect(badId.exitCode).toBe(1);
    expect(badId.stderr).toContain('file link "x" is not an id');
  });

  test("a missing file link is NOT_FOUND", async () => {
    installApi([{ method: "GET", path: "/api/v3/file_links/9/download", status: 404, body: NOT_FOUND }]);

    const result = await run(["wp", "file-link-url", "9", "--download"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("file link 9 does not exist or is not visible to you");
  });
});

describe("wp file-link-delete", () => {
  test("without --yes exits 10, previews the file, storage and work package, and deletes nothing", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/file_links/1337", body: FILE_LINK }]);

    const result = await run(["wp", "file-link-delete", "1337"], env, {});

    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("CONFIRMATION_REQUIRED");
    expect(result.stderr).toContain(
      "Links logo.png on storage It's no moon to work package 17 (Develop API); the file itself stays on the storage.",
    );
    expect(seen).toEqual(["GET /api/v3/file_links/1337"]);
  });

  test("with --yes deletes the file link", async () => {
    const seen = installApi([
      { method: "GET", path: "/api/v3/file_links/1337", body: FILE_LINK },
      { method: "DELETE", path: "/api/v3/file_links/1337", status: 200 },
    ]);

    const result = await run(["wp", "file-link-delete", "1337", "--yes"], env, {});

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Deleted file link 1337.\n");
    expect(seen).toEqual(["GET /api/v3/file_links/1337", "DELETE /api/v3/file_links/1337"]);
  });

  test("a missing file link is NOT_FOUND, with no delete", async () => {
    const seen = installApi([{ method: "GET", path: "/api/v3/file_links/9", status: 404, body: NOT_FOUND }]);

    const result = await run(["wp", "file-link-delete", "9", "--yes"], env, {});

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("file link 9 does not exist or is not visible to you");
    expect(seen).toEqual(["GET /api/v3/file_links/9"]);
  });

  test("a 5xx on the delete leaves the outcome unknown", async () => {
    installApi([
      { method: "GET", path: "/api/v3/file_links/1337", body: FILE_LINK },
      { method: "DELETE", path: "/api/v3/file_links/1337", status: 500, body: {} },
    ]);

    const result = await run(["wp", "file-link-delete", "1337", "--yes"], env, {});

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("whether the file link was deleted is unknown");
    expect(result.stderr).toContain("op-cli wp file-link-get 1337");
  });
});
