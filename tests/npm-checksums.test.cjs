'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { describe, test } = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const npmDir = path.join(__dirname, '..', 'npm');
const { version } = require('../npm/package.json');

const ASSETS = {
  'darwin-arm64': 'gsd-browser-darwin-arm64',
  'darwin-x64': 'gsd-browser-darwin-x64',
  'linux-arm64': 'gsd-browser-linux-arm64',
  'linux-x64': 'gsd-browser-linux-x64',
  'win32-arm64': 'gsd-browser-windows-arm64.exe',
  'win32-x64': 'gsd-browser-windows-x64.exe',
};
const HOST_ASSET = ASSETS[`${process.platform}-${process.arch}`];
const HOST_BINARY = process.platform === 'win32' ? 'gsd-browser.exe' : 'gsd-browser-bin';
const RELEASE_PATH = `/open-gsd/gsd-browser/releases/download/v${version}/${HOST_ASSET}`;
const RIGHT_FILE = Buffer.from(`made-up program ${version}\n`.repeat(100));

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function hashesFor(contents, forVersion = version) {
  const files = Object.fromEntries(Object.values(ASSETS).map((name) => [name, sha256(contents)]));
  return { version: forVersion, files };
}

function run(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, ...options }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code : 0, output: stdout + stderr });
    });
  });
}

// A copy of the package, as npm unpacks it.
function unpackedPackage(t, checksums) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skip = new Set([HOST_BINARY, 'checksums.json']);
  fs.cpSync(npmDir, root, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });
  if (checksums) fs.writeFileSync(path.join(root, 'checksums.json'), JSON.stringify(checksums));
  return root;
}

// Runs the real postinstall script. Its https requests reach a local server.
async function install(t, {
  checksums = hashesFor(RIGHT_FILE),
  root = unpackedPackage(t, checksums),
  respond,
  existing,
  online = true,
  readOnly = false,
}) {
  const target = path.join(root, 'bin', HOST_BINARY);
  if (existing) fs.writeFileSync(target, existing);

  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`https://${req.headers['x-test-host']}${req.url}`);
    respond(req, res, target);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const stop = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  if (online) t.after(stop);
  else await stop();

  const preload = path.join(root, `local-server-${port}.cjs`);
  fs.writeFileSync(preload, `
    const http = require('node:http');
    require('node:https').get = (url, options, callback) => {
      const { protocol, host, pathname } = new URL(url);
      if (protocol !== 'https:') throw new Error('requested ' + url);
      return http.get(
        { host: '127.0.0.1', port: ${port}, path: pathname, headers: { 'x-test-host': host } },
        callback,
      );
    };
  `);
  if (readOnly) fs.chmodSync(path.join(root, 'bin'), 0o555);
  const result = await run(process.execPath, ['-r', preload, path.join(root, 'scripts', 'postinstall.js')]);
  if (readOnly) fs.chmodSync(path.join(root, 'bin'), 0o755);
  return { ...result, requests, target, binFiles: fs.readdirSync(path.join(root, 'bin')).sort() };
}

function assertNothingInstalled(result) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /failed to download binary/);
  assert.deepEqual(result.binFiles, ['gsd-browser'], 'only the launcher stays in bin/');
}

describe('npm install', () => {
  test('installs the file that belongs to this version', async (t) => {
    const result = await install(t, {
      respond: (req, res) => {
        if (req.url !== RELEASE_PATH) return res.end(RIGHT_FILE);
        res.writeHead(302, { Location: 'https://files.example/program' });
        res.end();
      },
    });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.requests, [
      `https://github.com${RELEASE_PATH}`,
      'https://files.example/program',
    ]);
    assert.deepEqual(fs.readFileSync(result.target), RIGHT_FILE);
    assert.deepEqual(result.binFiles, ['gsd-browser', HOST_BINARY].sort());
    if (process.platform !== 'win32') assert.equal(fs.statSync(result.target).mode & 0o777, 0o755);
  });

  test('stops when one byte is different', async (t) => {
    const changed = Buffer.from(RIGHT_FILE);
    changed[50] ^= 1;
    const result = await install(t, { respond: (req, res) => res.end(changed) });
    assertNothingInstalled(result);
    assert.match(result.output, /does not match/);
  });

  test('stops when the file is cut off, with or without a stated length', async (t) => {
    const half = RIGHT_FILE.subarray(0, RIGHT_FILE.length / 2);
    assertNothingInstalled(await install(t, { respond: (req, res) => res.end(half) }));
    assertNothingInstalled(await install(t, {
      respond: (req, res) => {
        res.writeHead(200, { 'Content-Length': RIGHT_FILE.length });
        res.write(half, () => res.destroy());
      },
    }));
  });

  test('stops without a request when the package has no hash for the file', async (t) => {
    const respond = (req, res) => res.end(RIGHT_FILE);
    const oneMissing = hashesFor(RIGHT_FILE);
    delete oneMissing.files[HOST_ASSET];
    for (const checksums of [null, oneMissing, hashesFor(RIGHT_FILE, '0.0.1')]) {
      const result = await install(t, { checksums, respond });
      assertNothingInstalled(result);
      assert.deepEqual(result.requests, []);
    }
  });

  test('does not take another version when this one is not available', async (t) => {
    const result = await install(t, {
      respond: (req, res) => {
        if (req.url === RELEASE_PATH) {
          res.writeHead(404);
          return res.end();
        }
        if (req.url.endsWith('/releases/latest')) {
          const url = `https://github.com/other/${HOST_ASSET}`;
          return res.end(JSON.stringify({
            tag_name: 'v99.0.0',
            assets: [{ name: HOST_ASSET, browser_download_url: url }],
          }));
        }
        res.end('made-up program 99.0.0');
      },
    });
    assertNothingInstalled(result);
    assert.deepEqual(result.requests, [`https://github.com${RELEASE_PATH}`]);
  });

  test('stops when there is no network', async (t) => {
    const result = await install(t, { online: false });
    assertNothingInstalled(result);
    assert.match(result.output, /ECONNREFUSED/);
  });

  test('follows redirects only to https and only a few times', async (t) => {
    const redirectTo = (location) => (req, res) => {
      res.writeHead(302, { Location: location });
      res.end();
    };
    const plain = await install(t, { respond: redirectTo('http://files.example/program') });
    assertNothingInstalled(plain);
    assert.match(plain.output, /not https/);
    assert.equal(plain.requests.length, 1);

    const loop = await install(t, { respond: redirectTo('/again') });
    assertNothingInstalled(loop);
    assert.match(loop.output, /too many redirects/);
  });

  test('keeps a matching program and replaces any other', async (t) => {
    const respond = (req, res) => res.end(RIGHT_FILE);
    const kept = await install(t, { respond, existing: RIGHT_FILE });
    assert.equal(kept.status, 0, kept.output);
    assert.deepEqual(kept.requests, []);

    const replaced = await install(t, { respond, existing: 'something else' });
    assert.equal(replaced.status, 0, replaced.output);
    assert.deepEqual(fs.readFileSync(replaced.target), RIGHT_FILE);
  });

  test('removes an old program before the download starts', async (t) => {
    const present = [];
    const result = await install(t, {
      existing: 'old program',
      respond: (req, res, target) => {
        present.push(fs.existsSync(target));
        res.end('changed');
      },
    });
    assert.deepEqual(present, [false]);
    assertNothingInstalled(result);
  });

  test('stops and names an old program that cannot be removed', {
    skip: process.platform === 'win32' || process.getuid() === 0,
  }, async (t) => {
    const result = await install(t, {
      existing: 'old program',
      readOnly: true,
      respond: (req, res) => res.end(RIGHT_FILE),
    });
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(result.requests, []);
    assert.match(result.output, /old program/);
    assert.ok(result.output.includes(path.join('bin', HOST_BINARY)), result.output);
  });

  test('a failed install leaves the program of another install in place', async (t) => {
    const root = unpackedPackage(t, hashesFor(RIGHT_FILE));
    let firstDone;
    const afterFirst = new Promise((resolve) => { firstDone = resolve; });
    let secondAsked;
    const bothStarted = new Promise((resolve) => { secondAsked = resolve; });

    const first = install(t, {
      root,
      respond: async (req, res) => {
        await bothStarted;
        res.end(RIGHT_FILE);
      },
    });
    const second = install(t, {
      root,
      respond: async (req, res) => {
        secondAsked();
        await afterFirst;
        res.end('changed');
      },
    });

    const good = await first;
    firstDone();
    assert.equal(good.status, 0, good.output);
    const bad = await second;
    assert.equal(bad.status, 1, bad.output);
    assert.deepEqual(bad.binFiles, ['gsd-browser', HOST_BINARY].sort());
    assert.deepEqual(fs.readFileSync(good.target), RIGHT_FILE);
    if (process.platform !== 'win32') assert.equal(fs.statSync(good.target).mode & 0o777, 0o755);
  });

  test('uses the proxy that Node is told to use', {
    skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'),
  }, async (t) => {
    const root = unpackedPackage(t, hashesFor(RIGHT_FILE));
    const connects = [];
    const proxy = http.createServer().on('connect', (req, socket) => {
      connects.push(req.url);
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    t.after(() => proxy.close());
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const result = await run(process.execPath, [path.join(root, 'scripts', 'postinstall.js')], {
      env: { PATH: process.env.PATH, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxyUrl },
    });
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(connects, ['github.com:443']);
  });
});

describe('npm release hashes', () => {
  function builtFiles(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-built-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const name of Object.values(ASSETS)) fs.writeFileSync(path.join(dir, name), `made-up ${name}`);
    return dir;
  }
  const checksums = (root, ...args) =>
    run(process.execPath, [path.join(root, 'scripts', 'checksums.js'), ...args]);

  test('the packed package carries the hash of every platform file', async (t) => {
    const root = unpackedPackage(t);
    const built = builtFiles(t);
    const written = await checksums(root, 'write', built);
    assert.equal(written.status, 0, written.output);

    const { files, version: writtenVersion } = JSON.parse(
      fs.readFileSync(path.join(root, 'checksums.json'), 'utf8'),
    );
    assert.equal(writtenVersion, version);
    assert.deepEqual(files, Object.fromEntries(
      Object.values(ASSETS).map((name) => [name, sha256(`made-up ${name}`)]),
    ));

    const packed = await run(process.execPath, [path.join(root, 'scripts', 'build-package.js')]);
    assert.equal(packed.status, 0, packed.output);
    for (const name of Object.values(ASSETS)) {
      assert.ok(packed.output.includes(`${files[name]}  ${name}`), packed.output);
    }
    assert.equal((await checksums(root, 'verify', built)).status, 0);
  });

  test('writing stops when a built file is missing', async (t) => {
    const root = unpackedPackage(t);
    const built = builtFiles(t);
    fs.rmSync(path.join(built, ASSETS['win32-x64']));
    const written = await checksums(root, 'write', built);
    assert.equal(written.status, 1, written.output);
    assert.ok(!fs.existsSync(path.join(root, 'checksums.json')));
  });

  test('publishing stops when a hash is missing or a release file differs', async (t) => {
    const root = unpackedPackage(t);
    const built = builtFiles(t);
    assert.equal((await checksums(root, 'verify')).status, 1, 'no hashes at all');
    await checksums(root, 'write', built);
    assert.equal((await checksums(root, 'verify')).status, 0);

    const released = path.join(built, ASSETS['linux-arm64']);
    fs.appendFileSync(released, '!');
    const differs = await checksums(root, 'verify', built);
    assert.equal(differs.status, 1);
    assert.ok(differs.output.includes(ASSETS['linux-arm64']), differs.output);
    fs.rmSync(released);
    assert.equal((await checksums(root, 'verify', built)).status, 1, 'release file is missing');

    const file = path.join(root, 'checksums.json');
    const partial = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete partial.files[ASSETS['darwin-x64']];
    fs.writeFileSync(file, JSON.stringify(partial));
    assert.equal((await checksums(root, 'verify')).status, 1, 'one hash is missing');
    const packed = await run(process.execPath, [path.join(root, 'scripts', 'build-package.js')]);
    assert.equal(packed.status, 1, packed.output);
  });
});
