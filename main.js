const { Plugin, PluginSettingTab, Setting, SecretComponent, Notice, TFile, getAllTags, requestUrl } = require("obsidian");
const { createHash } = require("node:crypto");

function select(app, settings) {
  const paths = settings.paths.split("\n").map(p => p.trim().replace(/\/+$/, "")).filter(Boolean);
  const tags = settings.tags.toLowerCase().split(/[,\s]+/).filter(Boolean).map(t => t.replace(/^#/, ""));
  if (!paths.length && !tags.length) throw Error("Select files, folders or tags first.");
  return app.vault.getFiles().filter(file => {
    if (paths.some(p => file.path === p || file.path.startsWith(p + "/"))) return true;
    if (!tags.length || file.extension !== "md") return false;
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) throw Error("Wait for Obsidian to finish indexing notes.");
    return getAllTags(cache)?.some(t => tags.includes(t.slice(1).toLowerCase()));
  });
}

function validate(path) {
  if (path.split("/").some(p => !p || p === "." || p === ".." || /^\.git$/i.test(p) || p.includes("\\")))
    throw Error("Invalid repository path: " + path);
}

async function publish(app, settings, previous, api) {
  const { branch, folder, cleanup } = settings;
  validate(branch);
  if (folder) validate(folder);
  const files = select(app, settings);
  if (!files.length) throw Error("No matching files. Nothing was changed.");
  const head = await api("/git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/"));
  const parent = head.object.sha;
  const base = (await api("/git/commits/" + parent)).tree.sha;
  const remote = await api("/git/trees/" + base + "?recursive=1");
  if (remote.truncated) throw Error("Repository tree too large to compare safely.");
  const entries = new Map(remote.tree.map(e => [e.path, e]));
  const managed = new Map(previous);
  const next = new Map(managed);
  const wanted = new Set();
  const tree = [];
  for (const file of files) {
    const path = folder ? folder + "/" + file.path : file.path;
    validate(path);
    wanted.add(path);
    const bytes = Buffer.from(await app.vault.readBinary(file));
    const sha = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    const existing = entries.get(path);
    if (existing && existing.mode !== "100644") throw Error("Protected path: " + path);
    if (existing?.sha === sha) continue;
    if (existing && managed.get(path) !== existing.sha)
      throw Error("Remote file already exists or changed: " + path);
    const blob = await api("/git/blobs", { content: bytes.toString("base64"), encoding: "base64" });
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
    next.set(path, blob.sha);
  }
  if (cleanup) {
    for (const [path, sha] of managed) {
      if (wanted.has(path)) continue;
      const entry = entries.get(path);
      if (entry && (entry.sha !== sha || entry.mode !== "100644"))
        throw Error("Remote file changed: " + path);
      if (entry) tree.push({ path, mode: "100644", type: "blob", sha: null });
      next.delete(path);
    }
  }
  if (tree.length) {
    const result = await api("/git/trees", { base_tree: base, tree });
    const commit = await api("/git/commits", {
      message: "Publish vault updates", tree: result.sha, parents: [parent]
    });
    await api("/git/refs/heads/" + branch.split("/").map(encodeURIComponent).join("/"),
      { sha: commit.sha, force: false }, "PATCH");
  }
  return { count: tree.length, managed: [...next] };
}

module.exports = class GitPublisher extends Plugin {
  async onload() {
    this.data = { repo: "", secret: "", folder: "notes", branch: "main", paths: "", tags: "",
      interval: 0, cleanup: false, history: {}, ...await this.loadData() };
    this.addSettingTab(new Preferences(this.app, this));
    this.addCommand({ id: "publish", name: "Publish to GitHub now", callback: () => this.run() });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, item) => {
      if (!(item instanceof TFile) && !item.path) return;
      const paths = this.data.paths.split("\n").filter(Boolean);
      const selected = paths.includes(item.path);
      menu.addItem(i => i.setTitle(selected ? "Remove from publishing list" : "Add to publishing list")
        .setIcon("cloud-upload").onClick(() => {
          this.data.paths = (selected ? paths.filter(p => p !== item.path) : [...paths, item.path]).join("\n");
          return this.saveData(this.data);
        }));
    }));
    this.register(() => window.clearInterval(this.timer));
    this.app.workspace.onLayoutReady(() => this.schedule());
  }

  schedule() {
    window.clearInterval(this.timer);
    if (this.data.interval > 0)
      this.timer = window.setInterval(() => this.run(true), this.data.interval * 60000);
  }

  async run(auto = false) {
    if (this.busy) return;
    this.busy = true;
    try {
      const s = { ...this.data };
      const repo = s.repo.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/, "");
      if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw Error("Enter a GitHub owner/repository.");
      validate(repo);
      const token = s.secret && this.app.secretStorage.getSecret(s.secret);
      if (!token) throw Error("Select a GitHub token in settings.");
      const api = async (path, body, method = body ? "POST" : "GET") => {
        const response = await requestUrl({
          url: "https://api.github.com/repos/" + repo + path, method,
          headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
          contentType: "application/json", body: JSON.stringify(body), throw: false
        });
        if (response.status >= 300)
          throw Error("GitHub " + response.status + " — " + (response.json?.message || "Request failed"));
        return response.json;
      };
      const key = JSON.stringify([repo.toLowerCase(), s.branch, s.folder]);
      const result = await publish(this.app, s, this.data.history[key] || [], api);
      this.data.history[key] = result.managed;
      await this.saveData(this.data);
      if (!auto || result.count) new Notice(result.count ? "Published changes: " + result.count : "Already up to date.");
    } catch (error) {
      new Notice("Git Publisher — " + error.message, 9000);
    } finally {
      this.busy = false;
    }
  }
};

class Preferences extends PluginSettingTab {
  display() {
    const el = this.containerEl;
    el.empty();
    const plugin = this.plugin;
    const s = plugin.data;
    const set = (key, value) => {
      s[key] = value;
      plugin.schedule();
      return plugin.saveData(s);
    };
    const field = (name, key, placeholder) => new Setting(el).setName(name).addText(t =>
      t.setPlaceholder(placeholder).setValue(s[key]).onChange(v => set(key, v.trim())));
    field("Destination repository", "repo", "owner/repository");
    const auth = new Setting(el).setName("GitHub token").setDesc("Requires Contents read and write access.");
    new SecretComponent(this.app, auth.controlEl).setValue(s.secret).onChange(v => set("secret", v || ""));
    field("Existing branch", "branch", "main");
    field("Destination folder", "folder", "Blank for repository root");
    new Setting(el).setName("Vault paths").setDesc("One file or folder per line. Folders include all attachments.")
      .addTextArea(t => {
        t.inputEl.rows = 6;
        t.setValue(s.paths).onChange(v => set("paths", v));
      });
    field("Include notes with any of these tags", "tags", "#publish, #public");
    new Setting(el).setName("Remove previously published files when deselected or deleted")
      .setDesc("Only removes files this plugin wrote and that remain unchanged on GitHub.")
      .addToggle(t => t.setValue(s.cleanup).onChange(v => set("cleanup", v)));
    new Setting(el).setName("Automatic publishing interval in minutes").setDesc("0 disables automatic publishing.")
      .addText(t => {
        t.inputEl.type = "number";
        t.setValue(String(s.interval)).onChange(v => set("interval", Math.min(35000, Math.max(0, Math.floor(Number(v) || 0)))));
      });
    new Setting(el).addButton(b => b.setButtonText("Preview selection").onClick(() => {
      const preview = el.querySelector("pre");
      try {
        const files = select(this.app, s);
        preview.setText(files.length + " files\n" + files.map(f => f.path).sort().join("\n"));
      } catch (error) { preview.setText(error.message); }
    })).addButton(b => b.setButtonText("Publish now").setCta().onClick(() => plugin.run()));
    el.createEl("pre");
  }
}
