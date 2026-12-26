#!/usr/bin/env node
"use strict";

// write <dir>   Record the SHA-256 of every platform file in <dir> in checksums.json.
// verify [dir]  Check that checksums.json is complete, and that the files in [dir] match it.

const fs = require("fs");
const path = require("path");
const { PLATFORM_MAP, expectedSha256, sha256File } = require("./postinstall.js");
const { version } = require("../package.json");

const [command, dir] = process.argv.slice(2);
const names = Object.values(PLATFORM_MAP);

function write() {
  const files = {};
  for (const name of names) {
    files[name] = sha256File(path.join(dir, name));
  }
  fs.writeFileSync(
    path.join(__dirname, "..", "checksums.json"),
    `${JSON.stringify({ version, files }, null, 2)}\n`
  );
}

function verify() {
  for (const name of names) {
    const expected = expectedSha256(name);
    if (dir && sha256File(path.join(dir, name)) !== expected) {
      throw new Error(`${path.join(dir, name)} does not match checksums.json.`);
    }
  }
}

try {
  if (command === "write" && dir) write();
  else if (command === "verify") verify();
  else throw new Error("usage: checksums.js write <dir> | verify [dir]");
  console.log(`gsd-browser npm checksums: ${command} ${names.length} files for ${version}: ok`);
} catch (error) {
  console.error(`gsd-browser npm checksums: ${error.message}`);
  process.exit(1);
}
