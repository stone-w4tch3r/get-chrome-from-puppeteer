import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Browser, Cache, detectBrowserPlatform } from '@puppeteer/browsers';
import { getChrome } from '../dist/index.js';
import { changeBaseVersionUrlForTesting, resetBaseVersionUrlForTesting } from '../node_modules/@puppeteer/browsers/lib/browser-data/chrome.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const version = '130.0.6723.58';
const newer = '131.0.6778.33';
const platform = detectBrowserPlatform();
const linux = platform === 'linux';
const zip = await readFile(new URL('./fixtures/chrome-linux64.zip', import.meta.url));
const chromiumZip = await readFile(new URL('./fixtures/chrome-linux.zip', import.meta.url));

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'get-chrome-test-'));
  t.after(async () => {
    await chmod(dir, 0o755);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function seed(cacheDir, buildId = version, targetPlatform = platform) {
  const cache = new Cache(cacheDir);
  const executable = cache.computeExecutablePath({ browser: Browser.CHROME, buildId, platform: targetPlatform });
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, 'fixture');
  await chmod(executable, 0o755);
  return executable;
}

async function mirror(t) {
  const state = { current: version, offline: false, bad: false, wrongLayout: false, requests: [] };
  const server = createServer((req, res) => {
    state.requests.push(req.url);
    if (req.url.endsWith('.json')) {
      if (state.offline) { res.writeHead(503); res.end(); return; }
      const metadata = req.url.includes('milestone')
        ? { milestones: { 130: { version: state.current } } }
        : { channels: Object.fromEntries(['Stable', 'Beta', 'Dev', 'Canary'].map(channel => [channel, { version: state.current }])) };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(metadata)); return;
    }
    if (req.url.startsWith('/missing/')) { res.writeHead(404); res.end(); return; }
    const body = state.bad ? Buffer.from('invalid ZIP') : state.wrongLayout || req.url.includes('Linux_x64') ? chromiumZip : zip;
    res.setHeader('content-length', body.length); res.end(body);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  changeBaseVersionUrlForTesting(baseUrl);
  t.after(resetBaseVersionUrlForTesting);
  return { state, baseUrl };
}

async function command(args, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GET_CHROME_')) delete env[key];
  try { return { code: 0, ...await run(process.execPath, [cli, ...args], { env: { ...env, ...extra }, timeout: 10000 }) }; }
  catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

// Given a damaged cache, neither lookup nor installation may return a missing executable.
test('path-only rejects a partial cache without changing it', async t => {
  const cacheDir = await temporary(t);
  const cache = new Cache(cacheDir);
  const dir = cache.installationDir(Browser.CHROME, platform, version);
  await mkdir(dir, { recursive: true });
  await assert.rejects(getChrome({ version, cacheDir, pathOnly: true, update: true, installDeps: true }), /not installed|not executable/i);
  assert((await stat(dir)).isDirectory());
});

test('only the current platform can satisfy a cache lookup', async t => {
  const cacheDir = await temporary(t);
  const other = platform === 'win64' ? 'linux' : 'win64';
  const foreign = await seed(cacheDir, version, other);
  await assert.rejects(getChrome({ version, cacheDir, pathOnly: true }), /not installed/i);
  assert((await stat(foreign)).isFile());
});

test('relative cache returns an absolute usable path', async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir);
  const result = await getChrome({ version, cacheDir: path.relative(process.cwd(), cacheDir), pathOnly: true });
  assert.equal(result.executablePath, executable);
});

test('non-executable cached files are not successful lookups', { skip: process.platform === 'win32' }, async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir); await chmod(executable, 0o644);
  await assert.rejects(getChrome({ version, cacheDir, pathOnly: true }), /not installed|not executable/i);
});

test('partial installation is repaired without touching other builds', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl } = await mirror(t);
  await mkdir(new Cache(cacheDir).installationDir(Browser.CHROME, platform, version), { recursive: true });
  const other = await seed(cacheDir, newer);
  const result = await getChrome({ version, cacheDir, baseUrl, quiet: true });
  assert((await stat(result.executablePath)).isFile()); assert((await stat(other)).isFile());
});

test('a failed ZIP extraction can be retried successfully', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t); state.bad = true;
  await assert.rejects(getChrome({ version, cacheDir, baseUrl, quiet: true }));
  state.bad = false;
  const result = await getChrome({ version, cacheDir, baseUrl, quiet: true });
  assert((await stat(result.executablePath)).isFile());
  assert.equal(state.requests.length, 2);
});

test('a valid archive with no expected executable is rejected', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t); state.wrongLayout = true;
  await assert.rejects(getChrome({ version, cacheDir, baseUrl, quiet: true }), /executable/i);
});

// Given an installed selector, only update refreshes it; path-only stays offline and read-only.
for (const selector of ['stable', '130']) {
  test(`${selector} stays cached until update and path-only ignores update`, { skip: !linux }, async t => {
    const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
    const options = { version: selector, cacheDir, baseUrl, quiet: true };
    assert.equal((await getChrome(options)).buildId, version);
    const before = state.requests.length; state.current = newer; state.offline = true;
    assert.equal((await getChrome(options)).buildId, version);
    assert.equal((await getChrome({ ...options, pathOnly: true, update: true, installDeps: true })).buildId, version);
    assert.equal(state.requests.length, before);
    state.offline = false;
    assert.equal((await getChrome({ ...options, update: true })).buildId, newer);
    const again = state.requests.length;
    assert.equal((await getChrome({ ...options, version, update: true })).buildId, version);
    assert.equal(state.requests.length, again);
  });
}

test('path-only with an unknown selector does not request metadata', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { state } = await mirror(t);
  await assert.rejects(getChrome({ cacheDir, pathOnly: true }), /not installed/i);
  assert.equal(state.requests.length, 0);
});

test('cached installDeps reaches the privilege check', { skip: !linux || process.getuid?.() === 0 }, async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir);
  await writeFile(path.join(path.dirname(executable), 'deb.deps'), 'libc6');
  await assert.rejects(getChrome({ version, cacheDir, installDeps: true, quiet: true }), /root privileges/i);
  assert((await stat(executable)).isFile());
});

test('Chromium revision installs and reuses its own archive layout', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const result = await getChrome({ version: '1234567', chromium: true, cacheDir, baseUrl, quiet: true });
  assert((await stat(result.executablePath)).isFile());
  assert.equal((await getChrome({ version: '1234567', chromium: true, cacheDir, pathOnly: true })).executablePath, result.executablePath);
  assert.deepEqual(state.requests, ['/Linux_x64/1234567/chrome-linux.zip']);
});

test('HTTP download failure stays an error', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl } = await mirror(t);
  await assert.rejects(getChrome({ version, cacheDir, baseUrl: baseUrl + '/missing', quiet: true }), /404/);
});

test('invalid build IDs cannot create or remove cache paths', async t => {
  const cacheDir = await temporary(t);
  await assert.rejects(getChrome({ version: '../../outside', cacheDir, quiet: true, pathOnly: true }), /invalid|unsupported/i);
});

// Given CLI or environment output options, success and failure use the same format.
test('environment JSON errors have nonzero status and a JSON body', async t => {
  const cacheDir = await temporary(t);
  const result = await command([version, '--cache-dir', cacheDir, '--path-only'], { GET_CHROME_JSON: 'true' });
  assert.equal(result.code, 1); assert.match(JSON.parse(result.stdout).error, /not installed/i);
});

test('CLI JSON errors include argument validation failures', async () => {
  const result = await command(['--json', '--unknown']);
  assert.equal(result.code, 1); assert.match(JSON.parse(result.stdout).error, /Unknown option/);
});

test('extra positional versions fail instead of being ignored', async t => {
  const cacheDir = await temporary(t); await seed(cacheDir);
  const result = await command([version, 'nonsense', '--cache-dir', cacheDir, '--path-only', '--json']);
  assert.equal(result.code, 1); assert.match(JSON.parse(result.stdout).error, /one|single|positional/i);
});

test('CLI and environment can return the same cached path', async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir);
  const result = await command([], { GET_CHROME_VERSION: version, GET_CHROME_CACHE_DIR: cacheDir, GET_CHROME_JSON: '1', GET_CHROME_PATH_ONLY: 'true' });
  assert.equal(result.code, 0); assert.equal(JSON.parse(result.stdout).executablePath, executable);
  const override = await command([version, '--cache-dir', cacheDir, '--path-only'], { GET_CHROME_VERSION: newer, GET_CHROME_CACHE_DIR: path.join(cacheDir, 'absent') });
  assert.equal(override.code, 0); assert.equal(override.stdout.trim(), executable);
});

test('help and version remain available without downloads', async () => {
  assert.match((await command(['--help'])).stdout, /--chromium/);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal((await command(['-v'])).stdout.trim(), pkg.version);
});

// Given invalid local or remote build data, installation cannot escape its cache.
test('invalid selectors and cached aliases preserve files outside the cache', async t => {
  const root = await temporary(t); const cacheDir = path.join(root, 'cache');
  const sentinel = path.join(root, 'outside', 'keep');
  await mkdir(path.dirname(sentinel), { recursive: true }); await writeFile(sentinel, 'keep');
  await assert.rejects(getChrome({ version: '../../outside', cacheDir }), /invalid/i);
  new Cache(cacheDir).writeMetadata(Browser.CHROME, { aliases: { [`get-chrome:${platform}:stable`]: '../../outside' } });
  await assert.rejects(getChrome({ cacheDir }), /invalid/i);
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});

test('invalid remote build IDs fail before downloading or removing another build', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const existing = await seed(cacheDir); state.current = '../../outside';
  await assert.rejects(getChrome({ cacheDir, baseUrl }), /invalid/i);
  assert((await stat(existing)).isFile());
  assert.deepEqual(state.requests, ['/last-known-good-versions.json']);
});

test('ZIP extraction still works without a system unzip binary', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl } = await mirror(t);
  const result = await command([version, '--cache-dir', cacheDir, '--base-url', baseUrl, '--quiet', '--json'], { PATH: path.join(cacheDir, 'no-system-tools') });
  assert.equal(result.code, 0, result.stderr);
  assert((await stat(JSON.parse(result.stdout).executablePath)).isFile());
});

test('HTTP proxy environment still routes browser downloads', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const result = await command([version, '--cache-dir', cacheDir, '--base-url', 'http://mirror.invalid', '--quiet', '--json'], {
    HTTP_PROXY: baseUrl, http_proxy: baseUrl, HTTPS_PROXY: baseUrl, https_proxy: baseUrl,
    NO_PROXY: '', no_proxy: '', ALL_PROXY: '', all_proxy: '',
  });
  assert.equal(result.code, 0, result.stderr);
  assert((await stat(JSON.parse(result.stdout).executablePath)).isFile());
  assert.deepEqual(state.requests, [`http://mirror.invalid/${version}/linux64/chrome-linux64.zip`]);
});

// A failed refresh must leave the last usable selector association intact.
test('failed update preserves the previous working selector', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const first = await getChrome({ cacheDir, baseUrl, quiet: true });
  state.current = newer; state.wrongLayout = true;
  await assert.rejects(getChrome({ cacheDir, baseUrl, quiet: true, update: true }), /executable/i);
  state.offline = true; const before = state.requests.length;
  const cached = await getChrome({ cacheDir, pathOnly: true });
  assert.deepEqual(cached, first);
  assert((await stat(first.executablePath)).isFile());
  assert.equal(state.requests.length, before);
});

test('exact versions ignore numeric metadata aliases', async t => {
  const cacheDir = await temporary(t);
  const executable = await seed(cacheDir); await seed(cacheDir, newer);
  new Cache(cacheDir).writeMetadata(Browser.CHROME, { aliases: { [version]: newer } });
  const result = await getChrome({ version, cacheDir, pathOnly: true });
  assert.equal(result.executablePath, executable); assert.equal(result.buildId, version);
});

test('an absent alias target cannot trigger deletion of a valid exact build', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const executable = await seed(cacheDir);
  new Cache(cacheDir).writeMetadata(Browser.CHROME, { aliases: { [version]: newer } });
  const result = await getChrome({ version, cacheDir, baseUrl: baseUrl + '/missing', quiet: true });
  assert.equal(result.executablePath, executable);
  assert((await stat(executable)).isFile()); assert.equal(state.requests.length, 0);
});

test('metadata cannot redirect a lookup outside the requested installation', async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir);
  const outside = path.join(cacheDir, 'outside'); await writeFile(outside, 'fixture'); await chmod(outside, 0o755);
  new Cache(cacheDir).writeMetadata(Browser.CHROME, {
    aliases: {}, executablePaths: { [`${platform}-${version}`]: path.relative(new Cache(cacheDir).installationDir(Browser.CHROME, platform, version), outside) },
  });
  assert.equal((await getChrome({ version, cacheDir, pathOnly: true })).executablePath, executable);
});

test('conflicting installer metadata is rejected without damaging the cache', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const executable = await seed(cacheDir);
  await writeFile(path.join(path.dirname(executable), 'deb.deps'), 'libc6');
  new Cache(cacheDir).writeMetadata(Browser.CHROME, { aliases: { [version]: newer } });
  await assert.rejects(getChrome({ version, cacheDir, baseUrl, installDeps: true, quiet: true }), /metadata/i);
  assert((await stat(executable)).isFile()); assert.equal(state.requests.length, 0);
});

test('concurrent CLI installs share one download and preserve the executable', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl, state } = await mirror(t);
  const args = [version, '--cache-dir', cacheDir, '--base-url', baseUrl, '--quiet', '--json'];
  const results = await Promise.all([command(args), command(args), command(args)]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert((await stat(JSON.parse(result.stdout).executablePath)).isFile());
  }
  assert.equal(state.requests.length, 1);
});

test('programmatic cold install works with --input-type=module', { skip: !linux }, async t => {
  const cacheDir = await temporary(t); const { baseUrl } = await mirror(t);
  const script = `import {getChrome} from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)}; console.log(JSON.stringify(await getChrome(${JSON.stringify({ version, cacheDir, baseUrl, quiet: true })})));`;
  const { stdout } = await run(process.execPath, ['--input-type=module', '--eval', script], { timeout: 10000 });
  assert((await stat(JSON.parse(stdout).executablePath)).isFile());
});

test('read-only cache hits work and misses fail promptly', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const cacheDir = await temporary(t); const executable = await seed(cacheDir);
  await chmod(cacheDir, 0o555);

  const hit = await command([version, '--cache-dir', cacheDir, '--path-only', '--json']);
  assert.equal(hit.code, 0); assert.equal(JSON.parse(hit.stdout).executablePath, executable);
  const normal = await command([version, '--cache-dir', cacheDir, '--json']);
  assert.equal(normal.code, 0);
  const miss = await command([newer, '--cache-dir', cacheDir, '--quiet', '--json']);
  assert.equal(miss.code, 1); assert.match(JSON.parse(miss.stdout).error, /EACCES|EROFS|permission/i);
});
