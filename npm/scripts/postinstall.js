#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { createHash } = require("crypto");

const REPO = "open-gsd/gsd-browser";
const MAX_REDIRECTS = 10;

const PLATFORM_MAP = {
  "darwin-arm64": "gsd-browser-darwin-arm64",
  "darwin-x64": "gsd-browser-darwin-x64",
  "linux-arm64": "gsd-browser-linux-arm64",
  "linux-x64": "gsd-browser-linux-x64",
  "win32-arm64": "gsd-browser-windows-arm64.exe",
  "win32-x64": "gsd-browser-windows-x64.exe",
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function hasSha256(file, sha256) {
  try {
    return sha256File(file) === sha256;
  } catch (_) {
    return false;
  }
}

// checksums.json is written by the release from the files it built.
function expectedSha256(binaryName) {
  const { version } = require("../package.json");
  const file = path.join(__dirname, "..", "checksums.json");
  if (!fs.existsSync(file)) {
    throw new Error("This package has no checksums.json. Only a released package can download the binary.");
  }
  const checksums = JSON.parse(fs.readFileSync(file, "utf8"));
  if (checksums.version !== version) {
    throw new Error(`checksums.json is for version ${checksums.version}, not ${version}.`);
  }
  const sha256 = checksums.files && checksums.files[binaryName];
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`checksums.json has no SHA-256 for ${binaryName}.`);
  }
  return sha256;
}

function downloadFile(url, dest, get = https.get, redirects = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let handleRequestError = reject;
    get(url, { headers: { "User-Agent": "gsd-browser-npm" } }, (res) => {
      if (res.statusCode === 302 || res.statusCode === 301) {
        res.resume();
        let next;
        try {
          next = new URL(res.headers.location, url);
        } catch (_) {
          return reject(new Error(`redirect without a valid address from ${url}`));
        }
        if (next.protocol !== "https:") {
          return reject(new Error(`redirect from ${url} is not https`));
        }
        if (redirects === 0) {
          return reject(new Error(`too many redirects downloading ${url}`));
        }
        return downloadFile(next.href, dest, get, redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }

      try {
        ensureDir(path.dirname(dest));
      } catch (err) {
        return reject(new Error(`prepare ${dest} failed: ${err.message}`));
      }

      const file = fs.createWriteStream(dest);
      let settled = false;
      let failing = false;
      function settle(fn, value) {
        if (settled) return;
        settled = true;
        fn(value);
      }
      function cleanupPartial() {
        try {
          fs.rmSync(dest, { force: true });
        } catch (_) {
          // ignore cleanup failures
        }
      }
      function fail(error) {
        if (settled || failing) return;
        failing = true;
        file.once("close", () => {
          if (settled) return;
          cleanupPartial();
          settle(reject, error);
        });
        file.destroy();
      }
      handleRequestError = fail;

      file.on("error", (err) => {
        fail(new Error(`write ${dest} failed: ${err.message}`));
      });
      file.on("finish", () => {
        file.once("close", () => settle(resolve));
        file.close();
      });

      res.on("error", (err) => {
        fail(new Error(`download ${url} failed: ${err.message}`));
      });

      res.pipe(file);
    }).on("error", (err) => {
      handleRequestError(new Error(`download ${url} failed: ${err.message}`));
    });
  });
}

async function main() {
  const platform = process.platform;
  const arch = process.arch;
  const key = `${platform}-${arch}`;
  const binaryName = PLATFORM_MAP[key];

  if (!binaryName) {
    console.error(
      `gsd-browser: unsupported platform ${key}.\n` +
      `Supported: ${Object.keys(PLATFORM_MAP).join(", ")}`
    );
    process.exit(1);
  }

  const binDir = path.join(__dirname, "..", "bin");
  ensureDir(binDir);

  const isWindows = platform === "win32";
  const targetName = isWindows ? "gsd-browser.exe" : "gsd-browser-bin";
  const targetPath = path.join(binDir, targetName);
  const launcherPath = path.join(binDir, "gsd-browser");

  const { version } = require("../package.json");
  const url = `https://github.com/${REPO}/releases/download/v${version}/${binaryName}`;
  const tempPath = `${targetPath}.${process.pid}.download`;

  try {
    const sha256 = expectedSha256(binaryName);

    if (hasSha256(targetPath, sha256)) {
      if (!isWindows) {
        fs.chmodSync(targetPath, 0o755);
      }
      console.log(`gsd-browser: binary already present at ${targetPath}`);
    } else {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch (e) {
        throw new Error(
          `${targetPath} is an old program, not the file of version ${version}, ` +
          `and it could not be removed (${e.code}). Remove it and install again.`
        );
      }
      console.log(`gsd-browser: downloading ${binaryName} v${version}...`);
      await downloadFile(url, tempPath);
      if (sha256File(tempPath) !== sha256) {
        throw new Error(
          `The downloaded ${binaryName} does not match version ${version} of this package. It was removed.`
        );
      }
      if (!isWindows) {
        fs.chmodSync(tempPath, 0o755);
      }
      fs.renameSync(tempPath, targetPath);
      console.log(`gsd-browser: installed ${binaryName} (${version}) to ${targetPath}`);
    }

    if (fs.existsSync(launcherPath)) {
      fs.chmodSync(launcherPath, 0o755);
    }
  } catch (e) {
    // Only this install's own file: another install may have placed the program.
    try {
      fs.rmSync(tempPath, { force: true });
    } catch (_) {
      // report the first error, not the cleanup
    }
    console.error(
      `gsd-browser: failed to download binary.\n` +
      `  ${e.message}\n` +
      `  You can build from a repo checkout:\n` +
      `    git clone https://github.com/${REPO}.git\n` +
      `    cd gsd-browser\n` +
      `    cargo install --path cli`
    );
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`gsd-browser: postinstall failed: ${e.message}`);
    process.exit(1);
  });
}

module.exports = { PLATFORM_MAP, downloadFile, ensureDir, expectedSha256, sha256File };

