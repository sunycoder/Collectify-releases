const { test } = require("node:test");
const assert = require("node:assert/strict");
const { plan, client, artifacts } = require("../scripts/retention.cjs");
test("retain each plugin independently, all current app assets, drafts and future versions", () => {
  const tags = [
    "v5.7.9",
    "v5.7.26",
    "v5.7.27",
    "plugin-collectify.tasks-v1.0.4",
    "plugin-collectify.tasks-v1.0.5",
    "plugin-collectify.notes-v1.0.5",
    "unknown",
    "plugin-collectify.absent-v1.0.0",
  ];
  const releases = tags.map((tag_name, id) => ({ tag_name, id, draft: false }));
  releases.push(
    { tag_name: "v5.7.1", draft: true },
    { tag_name: "v5.7.2", prerelease: true },
  );
  assert.deepEqual(
    plan(releases, "v5.7.26", [
      { id: "collectify.tasks", version: "1.0.5" },
      { id: "collectify.notes", version: "1.0.5" },
    ]).map((r) => r.tag_name),
    ["v5.7.9", "plugin-collectify.tasks-v1.0.4"],
  );
  assert.throws(() => plan(releases, "invalid", []));
});
test("paginate beyond 100 releases before deciding what to remove", async () => {
  const pages = [];
  const c = client("sunycoder/Collectify-releases", "test", async (url) => {
    const page = Number(new URL(url).searchParams.get("page"));
    pages.push(page);
    return new Response(
      JSON.stringify(page === 1 ? Array(100).fill({ id: 1 }) : [{ id: 2 }]),
    );
  });
  assert.equal((await c.list("/releases")).length, 101);
  assert.deepEqual(pages, [1, 2]);
  assert.throws(() => client("another/repo"));
});
test("artifact sweep skips recent and active builds, deletes completed old artifacts only", async () => {
  const removed = [];
  const now = Date.UTC(2026, 11, 1);
  const c = {
    list: async () =>
      [1, 2, 3].map((id) => ({
        id,
        created_at: new Date(now - (id === 1 ? 1000 : 90000000)).toISOString(),
        workflow_run: { id },
      })),
    api: async (path, method) => {
      if (method === "DELETE") {
        removed.push(path);
        return;
      }
      return { status: path.endsWith("/2") ? "in_progress" : "completed" };
    },
  };
  assert.equal(await artifacts(c, undefined, now), 1);
  assert.deepEqual(removed, ["/actions/artifacts/3"]);
});
test("verification failure leaves all release deletions unstarted", async () => {
  const { verifyLatest, prune } = require("../scripts/retention.cjs");
  let deleted = false;
  const c = {
    api: async (_path, method) => {
      if (method === "DELETE") deleted = true;
      return { assets: [], tag_name: "v5.7.26" };
    },
  };
  await assert.rejects(async () => prune(c, await verifyLatest(c)), /metadata/);
  assert.equal(deleted, false);
});
test("verify all five platforms and plugin hashes before any old release is deleted", async () => {
  const { verifyLatest, prune } = require("../scripts/retention.cjs");
  const base =
    "https://github.com/sunycoder/Collectify-releases/releases/download/";
  const names = [
    "windows-x64-setup.exe",
    "macos-arm64.dmg",
    "macos-x64.dmg",
    "linux-x86_64.AppImage",
    "linux-amd64.deb",
  ];
  const files = names.map((n) => ({
    name: "Collectify-5.7.26-" + n,
    size: 100,
    sha256: "a".repeat(64),
    url: base + "v5.7.26/Collectify-5.7.26-" + n,
  }));
  const assets = files.map((f) => ({
    ...f,
    state: "uploaded",
    digest: "sha256:" + f.sha256,
    browser_download_url: f.url,
  }));
  assets.push(
    {
      name: "collectify-update.json",
      browser_download_url: base + "v5.7.26/collectify-update.json",
    },
    {
      name: "SHA256SUMS.txt",
      browser_download_url: base + "v5.7.26/SHA256SUMS.txt",
    },
  );
  const plugin = {
    id: "collectify.tasks",
    version: "1.0.5",
    size: 10,
    sha256: "b".repeat(64),
    url:
      base +
      "plugin-collectify.tasks-v1.0.5/collectify.tasks-1.0.5.collectify-plugin",
  };
  const catalog = { plugins: [plugin] };
  const deleted = [];
  const checked = [];
  const c = {
    api: async (p, m) => {
      if (m === "DELETE") {
        deleted.push(p);
        return;
      }
      if (p === "/releases/latest") return { tag_name: "v5.7.26", assets };
      if (p.startsWith("/contents/"))
        return {
          sha: "catalog",
          content: Buffer.from(JSON.stringify(catalog)).toString("base64"),
        };
      return {
        assets: [
          {
            name: "collectify.tasks-1.0.5.collectify-plugin",
            size: 10,
            state: "uploaded",
            digest: "sha256:" + plugin.sha256,
            browser_download_url: plugin.url,
          },
        ],
      };
    },
    list: async () => [
      { id: 1, tag_name: "v5.7.25" },
      { id: 2, tag_name: "plugin-collectify.tasks-v1.0.4" },
    ],
  };
  const read = async (url, range) => {
    if (range) {
      checked.push(url);
      return;
    }
    if (url.endsWith(".json")) return { version: "5.7.26", files };
    return files.map((f) => f.sha256 + "  " + f.name).join("\n");
  };
  const state = await verifyLatest(c, read);
  assert.equal(checked.length, 6);
  assert.equal(deleted.length, 0);
  await prune(c, state);
  assert.deepEqual(deleted, ["/releases/1", "/releases/2"]);
  deleted.length = 0;
  assets[0].digest = "wrong";
  await assert.rejects(() => verifyLatest(c, read), /Installer verification/);
  assert.equal(deleted.length, 0);
  assets[0].digest = "sha256:" + files[0].sha256;
  state.catalogSha = "stale";
  await assert.rejects(() => prune(c, state), /catalog changed/);
  assert.equal(deleted.length, 0);
});
