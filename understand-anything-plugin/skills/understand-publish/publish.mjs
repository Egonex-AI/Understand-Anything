#!/usr/bin/env node
// Uploads a project's knowledge graph to Understand Anything Cloud.
// Only the graph files in .understand-anything/ (or .ua/) are sent; source code never is.
// Zero dependencies; Node.js >= 18.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const FILES = [
  "knowledge-graph.json",
  "domain-graph.json",
  "meta.json",
  "diff-overlay.json",
  "config.json",
  "code-lessons.json",
];

function parseArgs(argv) {
  const args = { flags: new Set(), opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      args.opts.dir ??= a;
      continue;
    }
    const [k, v] = a.slice(2).split("=", 2);
    if (["public", "private", "login", "logout", "whoami", "help", "pull"].includes(k)) args.flags.add(k);
    else args.opts[k] = v ?? argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const server = (args.opts.server || process.env.UA_CLOUD_URL || "https://understand-anything.com").replace(/\/$/, "");
const credDir = join(homedir(), ".understand-anything");
const credFile = join(credDir, "cloud.json");

function readCreds() {
  try {
    return JSON.parse(readFileSync(credFile, "utf8"));
  } catch {
    return {};
  }
}

function saveCreds(all) {
  mkdirSync(credDir, { recursive: true });
  writeFileSync(credFile, JSON.stringify(all, null, 2));
  try {
    chmodSync(credFile, 0o600);
  } catch {
    // Some filesystems (e.g. Windows) do not support POSIX modes.
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}, token) {
  const headers = { Accept: "application/json", ...(init.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(server + path, { ...init, headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { message: text.slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, body };
}

async function deviceLogin() {
  const start = await api("/api/v1/device/code", { method: "POST" });
  if (!start.ok) throw new Error(`Could not start sign-in (${start.status}): ${start.body.message || start.body.error}`);
  const { device_code, user_code, verification_uri, verification_uri_complete, interval, expires_in } = start.body;
  console.log(`\nTo connect this device, open:\n\n  ${verification_uri_complete}\n\nand confirm the code ${user_code} (also accepted at ${verification_uri}).\n`);
  tryOpen(verification_uri_complete);
  const deadline = Date.now() + expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep((interval || 3) * 1000);
    const r = await api("/api/v1/device/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code, client_name: `CLI on ${safeHost()}` }),
    });
    if (r.ok && r.body.access_token) {
      const all = readCreds();
      all[server] = { token: r.body.access_token, login: r.body.login };
      saveCreds(all);
      console.log(`Signed in as ${r.body.login}.`);
      return r.body.access_token;
    }
    if (r.body.error !== "authorization_pending") throw new Error(`Sign-in failed: ${r.body.error || r.status}`);
  }
  throw new Error("Sign-in timed out. Run the command again.");
}

function safeHost() {
  try {
    return execFileSync("hostname", { encoding: "utf8" }).trim().slice(0, 40) || "this computer";
  } catch {
    return "this computer";
  }
}

function tryOpen(url) {
  if (process.env.CI || !process.stdout.isTTY) return;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const argv = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    execFileSync(cmd, argv, { stdio: "ignore", timeout: 3000 });
  } catch {
    // No browser available; the link is already printed.
  }
}

function git(dir, ...a) {
  try {
    return execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

function slugify(s) {
  return (
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "project"
  );
}

async function main() {
  if (args.flags.has("help")) {
    console.log(`Usage: understand-publish [project-path] [--public | --private] [--workspace <id>] [--project <id>]
       understand-publish --pull [--workspace <id>] [--project <id>]   download the latest graph into .understand-anything/
       understand-publish --login | --logout | --whoami

Environment: UA_CLOUD_TOKEN (API token, e.g. in CI), UA_CLOUD_URL (self-hosted server).`);
    return;
  }
  if (args.flags.has("logout")) {
    const all = readCreds();
    const saved = all[server]?.token;
    delete all[server];
    saveCreds(all);
    if (!saved) {
      console.log("Signed out.");
      return;
    }
    // Revoke the token on the server too, so a copy of it stops working.
    let revoked = false;
    try {
      const r = await api("/api/v1/token", { method: "DELETE", signal: AbortSignal.timeout(10000) }, saved);
      revoked = r.ok || r.status === 401;
    } catch {
      // Offline or the server is unreachable: the message below says how to revoke it.
    }
    console.log(
      revoked
        ? "Signed out. The token was revoked."
        : `Signed out on this computer. The token could not be revoked on the server; revoke it at ${server}/app/tokens.`,
    );
    return;
  }
  let token = process.env.UA_CLOUD_TOKEN || readCreds()[server]?.token;
  if (args.flags.has("login") || !token) {
    if (process.env.CI && !token) throw new Error("UA_CLOUD_TOKEN is not set. Create a token at " + server + "/app/tokens");
    token = await deviceLogin();
    if (args.flags.has("login")) return;
  }
  let me = await api("/api/v1/me", {}, token);
  if (me.status === 401 && !process.env.UA_CLOUD_TOKEN) {
    token = await deviceLogin();
    me = await api("/api/v1/me", {}, token);
  }
  if (!me.ok) throw new Error(`Could not reach Understand Anything Cloud (${me.status}): ${me.body.message || me.body.error}`);
  if (args.flags.has("whoami")) {
    console.log(`Signed in as ${me.body.login} at ${server}`);
    for (const w of me.body.workspaces) console.log(`  ${w.slug}  ${w.name}  (${w.kind}, ${w.plan}, ${w.role})`);
    return;
  }

  const projectDir = resolve(args.opts.dir || process.cwd());

  if (args.flags.has("pull")) {
    await pull(projectDir, me.body, token);
    return;
  }

  const uaDir = [".understand-anything", ".ua"].map((d) => join(projectDir, d)).find((d) => existsSync(join(d, "knowledge-graph.json")));
  if (!uaDir) throw new Error(`No knowledge graph found in ${projectDir}. Run /understand first.`);

  const files = {};
  let raw = 0;
  for (const f of FILES) {
    const p = join(uaDir, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    raw += text.length;
    try {
      files[f] = JSON.parse(text);
    } catch {
      console.warn(`Skipping ${f}: not valid JSON`);
    }
  }

  const { workspace, project } = target(projectDir, me.body);
  const ws = me.body.workspaces.find((w) => w.slug === workspace);
  if (!ws) throw new Error(`Workspace "${workspace}" not found. Run with --whoami to list your workspaces.`);
  const visibility = args.flags.has("public") ? "public" : args.flags.has("private") ? "private" : undefined;

  const payload = {
    name: args.opts.name || files["knowledge-graph.json"]?.project?.name || project,
    visibility,
    repoUrl: git(projectDir, "remote", "get-url", "origin"),
    commit: process.env.GITHUB_SHA || git(projectDir, "rev-parse", "HEAD"),
    branch: process.env.GITHUB_REF_NAME || git(projectDir, "rev-parse", "--abbrev-ref", "HEAD"),
    source: args.opts.source || (process.env.GITHUB_ACTIONS ? "github-action" : "cli"),
    files,
  };
  const body = gzipSync(Buffer.from(JSON.stringify(payload)));
  console.log(`Uploading ${Object.keys(files).length} graph files (${(raw / 1048576).toFixed(1)} MB) to ${workspace}/${project}...`);
  const r = await api(
    `/api/v1/workspaces/${encodeURIComponent(workspace)}/projects/${encodeURIComponent(project)}`,
    { method: "PUT", headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" }, body },
    token,
  );
  if (r.status === 402) {
    console.error(`\n${r.body.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (!r.ok) throw new Error(`Upload failed (${r.status}): ${r.body.message || r.body.error}`);
  const p = r.body.project;
  console.log(`\nPublished ${p.name} (${p.visibility}, ${p.nodes} nodes)\n  View:   ${p.url}\n  Manage: ${p.manageUrl}`);
}

function target(projectDir, me) {
  const root = git(projectDir, "rev-parse", "--show-toplevel") || projectDir;
  const workspace =
    args.opts.workspace || me.workspaces.find((w) => w.kind === "personal")?.slug || me.workspaces[0]?.slug;
  return { workspace, project: slugify(args.opts.project || basename(root)) };
}

/** Downloads the latest uploaded graph so another machine or a CI run can update it incrementally. */
async function pull(projectDir, me, token) {
  const { workspace, project } = target(projectDir, me);
  const existing = [".understand-anything", ".ua"].map((d) => join(projectDir, d)).find((d) => existsSync(d));
  const uaDir = existing || join(projectDir, ".understand-anything");
  mkdirSync(uaDir, { recursive: true });
  let count = 0;
  for (const f of FILES) {
    const res = await fetch(`${server}/api/v1/graph/${encodeURIComponent(workspace)}/${encodeURIComponent(project)}/${f}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`Download of ${f} failed (${res.status})`);
    writeFileSync(join(uaDir, f), await res.text());
    count++;
  }
  if (!count) {
    console.log(`No uploaded graph found for ${workspace}/${project}. Run /understand to create one.`);
    return;
  }
  console.log(`Downloaded ${count} graph files for ${workspace}/${project} into ${uaDir}`);
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
