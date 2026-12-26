'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { describe, test } = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { downloadFile, ensureDir } = require('../npm/scripts/postinstall.js');
const runNode = promisify(execFile);

async function downloadInChild(t, route, expectedOutput) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-download-child-'));
  const dest = path.join(tempDir, 'bin', 'gsd-browser-bin');
  const payload = 'hello gsd-browser';
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `https://127.0.0.1:${server.address().port}/binary` });
      return res.end('Redirecting');
    }
    if (req.url === '/unavailable') {
      res.writeHead(503);
      return res.end('Service unavailable');
    }
    res.end(payload);
  });
  server.keepAliveTimeout = 30_000;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${route}`;
  const postinstall = require.resolve('../npm/scripts/postinstall.js');
  const childScript = `
    const http = require('node:http');
    const [postinstall, url, dest] = process.argv.slice(1);
    const { downloadFile } = require(postinstall);
    const agent = new http.Agent({ keepAlive: true });
    downloadFile(url, dest, (url, options, callback) => {
      return http.get(url.replace('https:', 'http:'), { ...options, agent }, callback);
    }).then(
      () => console.log('downloaded'),
      (error) => console.log(error.message),
    );
  `;

  try {
    const { stdout } = await runNode(process.execPath, ['-e', childScript, postinstall, url, dest], {
      timeout: 3_000,
    });
    assert.equal(stdout.trim(), expectedOutput(url));
  } catch (error) {
    if (error.killed) {
      assert.equal(error.stdout.trim(), expectedOutput(url));
      assert.fail('Download settled but the child did not exit within 3 seconds');
    }
    throw error;
  }

  return { dest, payload };
}

describe('postinstall', () => {
  test('downloadFile exits after following a redirect on a keep-alive connection', async (t) => {
    const { dest, payload } = await downloadInChild(t, '/redirect', () => 'downloaded');
    assert.equal(fs.readFileSync(dest, 'utf8'), payload);
  });

  test('downloadFile exits after rejecting a non-200 response on a keep-alive connection', async (t) => {
    const { dest } = await downloadInChild(t, '/unavailable', (url) => `HTTP 503 downloading ${url}`);
    assert.ok(!fs.existsSync(dest));
  });

  test('ensureDir creates nested directories recursively', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-ensure-dir-'));
    const nested = path.join(tempDir, 'a', 'b', 'c');
    try {
      assert.ok(!fs.existsSync(nested));
      ensureDir(nested);
      assert.ok(fs.existsSync(nested));
      assert.ok(fs.statSync(nested).isDirectory());
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('downloadFile creates missing parent directory before writing', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-download-'));
    const payload = Buffer.from('hello gsd-browser');

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(payload);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const destDir = path.join(tempDir, 'bin');
    const dest = path.join(destDir, 'gsd-browser-bin');

    try {
      assert.ok(!fs.existsSync(destDir));
      await downloadFile(`http://127.0.0.1:${port}/binary`, dest, http.get);
      assert.ok(fs.existsSync(dest));
      assert.equal(fs.readFileSync(dest).toString(), payload.toString());
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      server.close();
    }
  });

  test('downloadFile removes the partial file when the download is interrupted', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-download-partial-'));

    const server = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '1024',
      });
      res.write(Buffer.from('partial'));
      res.socket.destroy();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const destDir = path.join(tempDir, 'bin');
    const dest = path.join(destDir, 'gsd-browser-bin');

    try {
      await assert.rejects(downloadFile(`http://127.0.0.1:${port}/binary`, dest, http.get));
      assert.ok(!fs.existsSync(dest), 'partial download should be removed');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      server.close();
    }
  });

  test('downloadFile rejects when the destination directory cannot be created', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-browser-download-err-'));
    const payload = Buffer.from('hello gsd-browser');

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(payload);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const parentFile = path.join(tempDir, 'not-a-dir');
    const dest = path.join(parentFile, 'gsd-browser-bin');

    try {
      fs.writeFileSync(parentFile, 'i am a file, not a directory');
      await assert.rejects(
        downloadFile(`http://127.0.0.1:${port}/binary`, dest, http.get),
        /failed|EEXIST|ENOTDIR/
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      server.close();
    }
  });
});
