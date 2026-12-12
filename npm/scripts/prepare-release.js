#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pkg = require("../package.json");
const { PLATFORM_MAP } = require("./postinstall");

const packageRoot = path.resolve(__dirname, "..");
const repoRoot = path.dirname(packageRoot);
const repository = process.env.GITHUB_REPOSITORY || "open-gsd/gsd-browser";
const tag = `v${pkg.version}`;
const assetCache = process.env.GSD_BROWSER_RELEASE_ASSETS;
const maxArchiveSize = 50 * 1024 * 1024;

function run(command, args) {
  const result = spawnSync(command, args, { cwd: packageRoot, encoding: "utf8", timeout: 125_000 });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.error || result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function download(url, args = []) {
  return run("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "2",
    "--proto", "=https", "--proto-redir", "=https", "--max-time", "90", ...args, url]);
}

function getRelease() {
  if (assetCache) return JSON.parse(fs.readFileSync(path.join(assetCache, "release.json"), "utf8"));
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("invalid GitHub repository name");
  return JSON.parse(download(`https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`));
}

function collectBinaries(directory, assets) {
  const binaries = Object.entries(PLATFORM_MAP).map(([platform, filename]) => {
    const asset = assets.find(entry => entry.name === filename);
    if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`release ${tag} has no SHA-256 for ${filename}`);
    }
    return { platform, filename, digest: asset.digest };
  });
  for (const { platform, filename, digest } of binaries) {
    const destination = path.join(directory, platform.startsWith("win32-") ? `${platform}.exe` : platform);
    if (assetCache) {
      fs.copyFileSync(path.join(assetCache, filename), destination);
    } else {
      const url = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${filename}`;
      download(url, ["--output", destination]);
    }
    const hash = createHash("sha256").update(fs.readFileSync(destination)).digest("hex");
    if (`sha256:${hash}` !== digest) throw new Error(`SHA-256 mismatch for ${filename}`);
    fs.chmodSync(destination, 0o755);
  }
}

function stagePlugin(directory) {
  const native = path.join(packageRoot, "bin", "native");
  const skill = path.join(packageRoot, "skills", "gsd-browser");
  for (const generated of [native, skill]) fs.rmSync(generated, { recursive: true, force: true });
  fs.cpSync(directory, native, { recursive: true });
  fs.cpSync(path.join(repoRoot, "gsd-browser-skill"), skill, { recursive: true });
  fs.mkdirSync(path.join(packageRoot, "docs"), { recursive: true });
  for (const file of ["docs/mcp.md", "docs/AGENT-BEST-PRACTICES.md", "scripts/mcp-quickstart.sh"]) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(packageRoot, file));
  }
  const manifest = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "gsd-browser",
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
  };
  fs.writeFileSync(path.join(packageRoot, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function checkArchive() {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const [pack] = JSON.parse(run(npm, ["pack", "--ignore-scripts", "--dry-run", "--json"]));
  const files = new Set(pack.files.map(file => file.path));
  for (const required of ["plugin.json", "mcp.json", "skills/gsd-browser/SKILL.md"]) {
    if (!files.has(required)) throw new Error(`npm archive is missing ${required}`);
  }
  if (files.has("bin/gsd-browser-bin") || files.has("bin/gsd-browser.exe")) {
    throw new Error("npm archive contains a local native binary outside bin/native");
  }
  for (const platform of Object.keys(PLATFORM_MAP)) {
    const filename = platform.startsWith("win32-") ? `${platform}.exe` : platform;
    if (!files.has(`bin/native/${filename}`)) throw new Error(`npm archive is missing ${filename}`);
  }
  if (pack.size > maxArchiveSize) throw new Error(`npm archive exceeds the Codex 50 MiB limit (${pack.size} bytes)`);
  console.error(`gsd-browser npm release: ${pack.filename} (${pack.size} bytes)`);
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gsd-browser-npm-release-"));
try {
  const release = getRelease();
  if (release.tag_name !== tag || release.draft || !Array.isArray(release.assets)) {
    throw new Error(`expected a published GitHub release for ${tag}`);
  }
  collectBinaries(directory, release.assets);
  stagePlugin(directory);
  checkArchive();
} catch (error) {
  console.error(`gsd-browser npm release: ${error.message}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
