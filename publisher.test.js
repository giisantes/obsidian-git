const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");

function fixture() {
  const remote = new Map();
  const notices = [];
  const calls = [];
  const files = ["docs/a.md", "docs/image.png", "tag.md", "docs2/private.md"].map(path =>
    ({ path, extension: path.split(".").pop(), content: Buffer.from(path) }));
  const obsidian = {
    Plugin: class {}, PluginSettingTab: class {},
    Notice: class { constructor(text) { notices.push(text); } },
    getAllTags: file => file.path === "tag.md" ? ["#Publish"] : [],
    requestUrl: async ({url, body}) => {
      const path = url.split("/git/")[1];
      calls.push(path);
      const data = body && JSON.parse(body);
      let json;
      if (path === "ref/heads/main") json = { object: { sha: "head" } };
      else if (path === "commits/head") json = { tree: { sha: "base" } };
      else if (path === "trees/base?recursive=1") json = { tree: [...remote.values()] };
      else if (path === "blobs") {
        const bytes = Buffer.from(data.content, "base64");
        json = { sha: crypto.createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex") };
      } else if (path === "trees") {
        for (const e of data.tree) e.sha ? remote.set(e.path, e) : remote.delete(e.path);
        json = { sha: "tree" };
      } else if (path === "commits") json = { sha: "commit" };
      else if (path === "refs/heads/main" && data.force === false) json = {};
      else throw Error("Unexpected request " + path);
      return { status: 200, json };
    }
  };
  const mod = {};
  new Function("module", "require", fs.readFileSync(require.resolve("./main"), "utf8"))(
    mod, id => id === "obsidian" ? obsidian : require(id));
  const plugin = new mod.exports();
  plugin.app = { vault: { getFiles: () => files, readBinary: f => f.content },
    metadataCache: { getFileCache: f => f }, secretStorage: { getSecret: () => "mock" } };
  plugin.saveData = async () => {};
  plugin.data = { repo: "example/test", folder: "notes", branch: "main", secret: "test",
    paths: "docs", tags: "#publish", history: {} };
  return { plugin, remote, files, calls, notices };
}

test("folder boundaries, tags, binary data, unchanged runs and updates", async () => {
  const { plugin, remote, files, calls, notices } = fixture();
  files[1].content = Buffer.from([0, 255, 128]);
  await plugin.run();
  assert.deepEqual([...remote.keys()], ["notes/docs/a.md", "notes/docs/image.png", "notes/tag.md"]);
  assert.equal(calls.at(-1), "refs/heads/main");
  await plugin.run();
  assert.equal(notices.at(-1), "Already up to date.");
  files[0].content = Buffer.from("updated");
  await plugin.run();
  assert.equal(notices.at(-1), "Published changes: 1");
});

test("cleanup is optional and preserves unrelated files", async () => {
  const { plugin, remote } = fixture();
  remote.set("LICENSE", { path: "LICENSE", sha: "other" });
  await plugin.run();
  plugin.data.paths = "";
  await plugin.run();
  assert.equal(remote.size, 4);
  plugin.data.cleanup = true;
  await plugin.run();
  assert.deepEqual([...remote.keys()], ["LICENSE", "notes/tag.md"]);
});

test("remote edits block cleanup and empty selections never wipe files", async () => {
  const { plugin, remote, notices } = fixture();
  await plugin.run();
  remote.get("notes/docs/a.md").sha = "changed";
  plugin.data.cleanup = true;
  plugin.data.paths = "";
  await plugin.run();
  assert.match(notices.at(-1), /Remote file changed/);
  plugin.data.tags = "";
  await plugin.run();
  assert.match(notices.at(-1), /Select files/);
  assert.equal(remote.size, 3);
});
