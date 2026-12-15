const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBrowserManager, parseOmahaResponse } = require('../src/browsers');

const HISTORY = ['150.0.7871.124', '150.0.7871.10', '149.0.1.1', '148.0.0.1', '100.0.0.1'];
// Google only serves some builds: 150.0.7871.124 is missing, so the older 150 build must be picked.
const AVAILABLE = new Set(['150.0.7871.10', '149.0.1.1', '100.0.0.1']);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-browsers-'));

// Stands in for the network and dpkg: "downloads" a file and "unpacks" a fake chrome binary.
function fakeManager(cacheDir, extra = {}) {
  const calls = { downloads: [] };
  const manager = createBrowserManager({
    cacheDir,
    platform: 'linux',
    arch: 'x64',
    fetchVersions: async () => HISTORY,
    probe: async (v) => AVAILABLE.has(v),
    download: async (version, dest, onProgress) => {
      calls.downloads.push(version);
      onProgress(50, 100);
      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(dest, 'deb');
    },
    unpack: async (deb, dir) => {
      fs.mkdirSync(path.join(dir, 'opt', 'google', 'chrome'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'opt', 'google', 'chrome', 'chrome'), '');
    },
    ...extra,
  });
  return { manager, calls };
}

test('lists only majors that Google serves a build for, newest first', async () => {
  const { manager } = fakeManager(tmp());
  // 148 has no available build, so it is left out.
  assert.deepEqual(await manager.listVersions(), ['150', '149', '100']);
});

test('a major resolves to its newest available build', async () => {
  const dir = tmp();
  const { manager, calls } = fakeManager(dir);
  const exe = await manager.ensureBrowser('150');
  assert.deepEqual(calls.downloads, ['150.0.7871.10']);
  assert.equal(exe, path.join(dir, '150.0.7871.10', 'opt', 'google', 'chrome', 'chrome'));
  assert.ok(fs.existsSync(exe));
});

test('simultaneous requests for one build share one download', async () => {
  const { manager, calls } = fakeManager(tmp());
  const [a, b] = await Promise.all([manager.ensureBrowser('150'), manager.ensureBrowser('150')]);
  assert.equal(a, b);
  assert.equal(calls.downloads.length, 1);
});

test('a later profile reuses the build, and so does an app restart', async () => {
  const cacheDir = tmp();
  const first = fakeManager(cacheDir);
  await first.manager.ensureBrowser('150');
  await first.manager.ensureBrowser('150');
  assert.equal(first.calls.downloads.length, 1);

  const restarted = fakeManager(cacheDir);
  await restarted.manager.ensureBrowser('150');
  assert.equal(restarted.calls.downloads.length, 0);
});

test('download progress is tagged with the full build version', async () => {
  const seen = [];
  const { manager } = fakeManager(tmp(), { onProgress: (p) => seen.push(p) });
  await manager.ensureBrowser('150');
  assert.deepEqual(seen, [{ version: '150.0.7871.10', downloaded: 50, total: 100 }]);
});

test('rejects anything that is not a major version before any lookup', async () => {
  const { manager, calls } = fakeManager(tmp());
  await assert.rejects(manager.ensureBrowser('../../etc'), /invalid Chromium version/);
  await assert.rejects(manager.ensureBrowser('150.0.7871.10'), /invalid Chromium version/);
  assert.equal(calls.downloads.length, 0);
});

test('reports a major that has no available build', async () => {
  const { manager } = fakeManager(tmp());
  await assert.rejects(manager.ensureBrowser('148'), /no Chromium 148 build is available/);
});

test('lists downloaded builds and removes one', async () => {
  const dir = tmp();
  const { manager } = fakeManager(dir);
  await manager.ensureBrowser('150');
  assert.deepEqual(manager.listInstalled(), ['150.0.7871.10']);
  manager.removeInstalled('150.0.7871.10');
  assert.deepEqual(manager.listInstalled(), []);
  assert.equal(fs.existsSync(path.join(dir, '150.0.7871.10')), false);
});

test('removing rejects anything that is not a build version', () => {
  const { manager } = fakeManager(tmp());
  assert.throws(() => manager.removeInstalled('../../'), /invalid build version/);
});

test('macOS and non-x64 systems list no builds', async () => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'arm64'], ['linux', 'arm64']]) {
    const manager = createBrowserManager({ cacheDir: tmp(), platform, arch, fetchVersions: async () => HISTORY });
    assert.deepEqual(await manager.listVersions(), []);
  }
});

// Google's update server pins one build per major; 148 is no longer served.
const WIN_BUILDS = {
  150: { version: '150.0.7871.187', url: 'https://dl.google.com/x/150.exe', sha256: 'a'.repeat(64) },
  149: { version: '149.0.7827.201', url: 'https://dl.google.com/x/149.exe', sha256: 'b'.repeat(64) },
};

function fakeWindowsManager(cacheDir, extra = {}) {
  const calls = { downloads: [], lookups: [], platforms: [] };
  const manager = createBrowserManager({
    cacheDir,
    platform: 'win32',
    arch: 'x64',
    fetchVersions: async (platform) => { calls.platforms.push(platform); return HISTORY; },
    lookup: async (major) => { calls.lookups.push(major); return WIN_BUILDS[major] || null; },
    download: async (version, dest, onProgress, build) => {
      calls.downloads.push(build.url);
      onProgress(5, 10);
      fs.writeFileSync(dest, 'exe');
    },
    unpack: async (installer, dir) => {
      fs.mkdirSync(path.join(dir, 'Chrome-bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'Chrome-bin', 'chrome.exe'), '');
    },
    ...extra,
  });
  return { manager, calls };
}

test('windows lists the majors the update server serves', async () => {
  const { manager, calls } = fakeWindowsManager(tmp());
  assert.deepEqual(await manager.listVersions(), ['150', '149']);
  assert.deepEqual(calls.platforms, ['win64']);
  assert.deepEqual(calls.lookups.sort(), ['100', '148', '149', '150']);
});

test('windows downloads the pinned installer and unpacks chrome.exe', async () => {
  const dir = tmp();
  const seen = [];
  const { manager, calls } = fakeWindowsManager(dir, { onProgress: (p) => seen.push(p) });
  const exe = await manager.ensureBrowser('149');
  assert.equal(exe, path.join(dir, '149.0.7827.201', 'Chrome-bin', 'chrome.exe'));
  assert.ok(fs.existsSync(exe));
  assert.deepEqual(calls.downloads, ['https://dl.google.com/x/149.exe']);
  assert.deepEqual(seen, [{ version: '149.0.7827.201', downloaded: 5, total: 10 }]);
  assert.deepEqual(manager.listInstalled(), ['149.0.7827.201']);
  assert.equal(fs.existsSync(path.join(dir, '149.0.7827.201.exe')), false);

  // A restart reuses the build without the network.
  const offline = fakeWindowsManager(dir, { fetchVersions: async () => { throw new Error('offline'); } });
  assert.equal(await offline.manager.ensureBrowser('149'), exe);
});

test('windows skips a major whose lookup keeps failing and retries a dropped one', async () => {
  const attempts = {};
  const { manager } = fakeWindowsManager(tmp(), {
    lookup: async (major) => {
      attempts[major] = (attempts[major] || 0) + 1;
      if (major === '150') throw new Error('reset');
      if (major === '149' && attempts[major] === 1) throw new Error('reset');
      return WIN_BUILDS[major] || null;
    },
  });
  assert.deepEqual(await manager.listVersions(), ['149']);
  assert.equal(attempts['150'], 2);
});

test('windows reports an error when every lookup fails, and retries later', async () => {
  let down = true;
  const { manager } = fakeWindowsManager(tmp(), {
    lookup: async (major) => { if (down) throw new Error('offline'); return WIN_BUILDS[major] || null; },
  });
  await assert.rejects(manager.listVersions(), /offline/);
  down = false;
  assert.deepEqual(await manager.listVersions(), ['150', '149']);
});

test('windows reports a major the update server no longer serves', async () => {
  const { manager } = fakeWindowsManager(tmp());
  await assert.rejects(manager.ensureBrowser('148'), /no Chromium 148 build is available/);
});

test('an unpack without chrome.exe is not treated as installed', async () => {
  const dir = tmp();
  const { manager } = fakeWindowsManager(dir, { unpack: async () => {} });
  await assert.rejects(manager.ensureBrowser('150'), /did not contain the browser/);
  assert.deepEqual(manager.listInstalled(), []);
});

const OMAHA_OK = '<?xml version="1.0" encoding="UTF-8"?><response protocol="3.0" server="prod">'
  + '<app appid="{8A69D345-D564-463C-AFF1-A69D9E530F96}" status="ok"><updatecheck status="ok"><urls>'
  + '<url codebase="http://dl.google.com/edgedl/release2/chrome/abc_155.0.8059.85/"/>'
  + '<url codebase="https://edgedl.me.gvt1.com/edgedl/release2/chrome/abc_155.0.8059.85/"/>'
  + '<url codebase="https://dl.google.com/edgedl/release2/chrome/abc_155.0.8059.85/"/>'
  + '</urls><manifest version="155.0.8059.85"><actions><action event="install" run="155.0.8059.85_chrome_installer_uncompressed.exe"/></actions>'
  + `<packages><package fp="1.x" hash="x=" hash_sha256="${'2A'.repeat(32)}" name="155.0.8059.85_chrome_installer_uncompressed.exe" required="true" size="520460712"/></packages>`
  + '</manifest></updatecheck></app></response>';

test('parses the update server answer into an https download on dl.google.com', () => {
  assert.deepEqual(parseOmahaResponse(OMAHA_OK, '155'), {
    version: '155.0.8059.85',
    url: 'https://dl.google.com/edgedl/release2/chrome/abc_155.0.8059.85/155.0.8059.85_chrome_installer_uncompressed.exe',
    sha256: '2a'.repeat(32),
    size: 520460712,
  });
});

test('an unserved, mismatched or malformed answer yields no build', () => {
  assert.equal(parseOmahaResponse('<response><app status="ok"><updatecheck status="noupdate"/></app></response>', '140'), null);
  assert.equal(parseOmahaResponse(OMAHA_OK, '154'), null);
  assert.equal(parseOmahaResponse(OMAHA_OK.replace('name="155', 'name="../155'), '155'), null);
  assert.equal(parseOmahaResponse(OMAHA_OK.replace(/https:\/\//g, 'http://'), '155'), null);
  assert.equal(parseOmahaResponse('', '155'), null);
});

test('a failed version lookup is retried on the next request', async () => {
  let calls = 0;
  const manager = createBrowserManager({
    cacheDir: tmp(),
    platform: 'linux',
    arch: 'x64',
    fetchVersions: async () => {
      calls++;
      if (calls === 1) throw new Error('offline');
      return HISTORY;
    },
    probe: async (v) => AVAILABLE.has(v),
  });
  await assert.rejects(manager.listVersions(), /offline/);
  assert.deepEqual(await manager.listVersions(), ['150', '149', '100']);
});

test('an installed build is used without asking the network', async () => {
  const dir = tmp();
  const first = fakeManager(dir);
  await first.manager.ensureBrowser('150');

  const offline = createBrowserManager({
    cacheDir: dir,
    platform: 'linux',
    arch: 'x64',
    fetchVersions: async () => { throw new Error('offline'); },
    probe: async () => { throw new Error('offline'); },
  });
  const exe = await offline.ensureBrowser('150');
  assert.match(exe, /150\.0\.7871\.10/);
});
