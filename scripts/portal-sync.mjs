#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: bun run portal:validate | bun run portal:plan | bun run portal:apply [--config config/portal.yaml]";
const args = process.argv.slice(2);
const mode = args[0];
if (!["validate", "plan", "apply"].includes(mode)) throw new Error(usage);
const configPath = args.includes("--config") ? args[args.indexOf("--config") + 1] : "config/portal.yaml";
if (!configPath) throw new Error("Missing --config value");
const config = parse(await readFile(configPath, "utf8"), { uniqueKeys: true });
const validId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
if (!config?.portal || !validId.test(config.portal.id) || !Array.isArray(config.servers)) throw new Error("Expected portal.id and servers[]");
const ids = new Set();
for (const s of config.servers) {
  if (!validId.test(s.id || "") || ids.has(s.id)) throw new Error("Invalid or duplicate server id: " + s.id);
  ids.add(s.id);
  if (!s.name || !s.url || !s.auth) throw new Error("Missing name/url/auth for " + s.id);
  const u = new URL(s.url);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) throw new Error("Upstreams require plain HTTPS URL: " + s.id);
  if (!["none", "bearer"].includes(s.auth.type)) throw new Error("Unsupported auth type for " + s.id);
  if (s.auth.type === "none" && s.auth.tokenEnv) throw new Error("Unexpected tokenEnv for " + s.id);
  if (s.auth.tokenEnv && !/^[A-Z_][A-Z0-9_]*$/.test(s.auth.tokenEnv)) throw new Error("Invalid tokenEnv for " + s.id);
  if (s.onBehalf === true && s.auth.type !== "oauth") throw new Error("onBehalf requires upstream OAuth: " + s.id);
}
if (mode === "validate") {
  console.log(JSON.stringify({ valid: true, portal: config.portal, servers: config.servers.map(s => ({ id: s.id, auth: s.auth.type, enabled: s.enabled !== false })) }, null, 2));
  process.exit(0);
}
// cf resolves the account from its OAuth session or CLOUDFLARE_ACCOUNT_ID.
const cfBin = fileURLToPath(new URL("../node_modules/.bin/cf", import.meta.url));
// The default login is sufficient. A dedicated named profile is optional.
const profile = process.env.CF_MCP_PROFILE;
function api(method, path, body) {
  const parts = path.split("/").filter(Boolean);
  let command;
  if (parts[0] === "portals" && parts.length === 2) {
    command = ["mcp", "portals", method === "GET" ? "read" : "update", parts[1]];
  } else if (parts[0] === "servers" && parts.length === 1 && method === "GET") {
    command = ["mcp", "servers", "list", "--per-page", "100"];
  } else if (parts[0] === "servers" && parts.length === 1 && method === "POST") {
    command = ["mcp", "servers", "create"];
  } else if (parts[0] === "servers" && parts.length === 3 && parts[2] === "sync" && method === "POST") {
    command = ["mcp", "servers", "sync", parts[1]];
  } else {
    throw new Error("Unsupported Cloudflare API operation " + method + " " + path);
  }
  if (profile) command.push("--profile", profile);
  let temp;
  try {
    if (body !== undefined) {
      // Do not place bearer tokens on the command line or write to the repo.
      temp = mkdtempSync(join(tmpdir(), "mcp-portal-"));
      const file = join(temp, "request.json");
      writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
      command.push("--body", "@" + file);
    }
    const output = execFileSync(cfBin, command, {
      encoding: "utf8", maxBuffer: 20 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result = JSON.parse(output);
    if (result && result.success === false) throw new Error(JSON.stringify(result.errors || result));
    return result?.result ?? result;
  } catch (err) {
    throw new Error("cf " + method + " " + path + " failed: " +
      (err.stderr?.toString().slice(0, 1200) || err.message));
  } finally {
    if (temp) rmSync(temp, { force: true, recursive: true });
  }
}
const portal = await api("GET", "/portals/" + encodeURIComponent(config.portal.id));
if (config.portal.hostname && portal.hostname !== config.portal.hostname) throw new Error("Portal hostname mismatch: " + portal.hostname);
const remoteServers = await api("GET", "/servers");
const byId = new Map(remoteServers.map(s => [s.id, s]));
const existingMembers = portal.servers || [];
const members = [...existingMembers];
const actions = [];
for (const s of config.servers) {
  if (s.enabled === false) { actions.push({ id: s.id, action: "skip-disabled" }); continue; }
  const remote = byId.get(s.id);
  if (remote && remote.hostname !== s.url) throw new Error("Existing upstream URL mismatch for " + s.id + ": refusing to overwrite");
  if (remote && remote.auth_type !== (s.auth.type === "none" ? "unauthenticated" : "bearer")) throw new Error("Auth type mismatch for existing " + s.id);
  if (!remote && s.auth.type === "bearer" && !s.auth.tokenEnv) throw new Error("New bearer server " + s.id + " requires auth.tokenEnv");
  if (s.auth.tokenEnv && !process.env[s.auth.tokenEnv] && !remote) throw new Error("Missing environment variable: " + s.auth.tokenEnv);
  const existing = members.find(m => m.server_id === s.id);
  if (!existing) members.push({ server_id: s.id, on_behalf: Boolean(s.onBehalf) });
  if (!remote) actions.push({ id: s.id, action: "create", attach: !existing });
  else actions.push({ id: s.id, action: existing ? "keep" : "attach" });
}
console.log(JSON.stringify({ portal: portal.hostname, mode, actions, preservedUnmanaged: existingMembers.filter(m => !ids.has(m.server_id)).map(x => x.server_id) }, null, 2));
if (mode === "plan") process.exit(0);
for (const s of config.servers) {
  if (s.enabled === false || byId.has(s.id)) continue;
  const body = {
    id: s.id, name: s.name, hostname: s.url, description: s.description || "",
    auth_type: s.auth.type === "none" ? "unauthenticated" : "bearer",
    ...(s.auth.type === "bearer" ? { auth_credentials: process.env[s.auth.tokenEnv] } : {}),
  };
  await api("POST", "/servers", body);
  console.log("Created upstream " + s.id);
}
if (members.length !== existingMembers.length) {
  const body = {
    name: portal.name, hostname: portal.hostname,
    code_mode: portal.code_mode, secure_web_gateway: portal.secure_web_gateway,
    ...(portal.description ? { description: portal.description } : {}),
    servers: members,
  };
  await api("PUT", "/portals/" + encodeURIComponent(config.portal.id), body);
  console.log("Portal membership updated");
}
for (const s of config.servers) {
  if (s.enabled === false || byId.has(s.id)) continue;
  const synced = await api("POST", "/servers/" + encodeURIComponent(s.id) + "/sync");
  console.log("Synced", s.id, synced.status, (synced.tools || []).length, "tools");
  if (synced.status !== "ready") process.exitCode = 1;
}
