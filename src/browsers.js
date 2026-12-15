const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const crypto = require('node:crypto');
const { extractArchive } = require('./archive');
const { downloadFile } = require('./download');
const { listResources, extractResource } = require('./pe-resources');

const historyUrl = (platform) =>
  `https://versionhistory.googleapis.com/v1/chrome/platforms/${platform}/channels/stable/versions?pageSize=500`;
const OMAHA_URL = 'https://tools.google.com/service/update2';
const CHROME_APP_ID = '{8A69D345-D564-463C-AFF1-A69D9E530F96}';
const MAJOR_RE = /^\d{2,3}$/;
const VERSION_DIR_RE = /^\d+\.\d+\.\d+\.\d+$/;
const PROBE_CONCURRENCY = 15;
// Google's update server only answers for its most recent majors, so older ones are not asked for.
const WINDOWS_MAJOR_LIMIT = 16;
const LOOKUP_CONCURRENCY = 6;
const LINUX_BINARY = path.join('opt', 'google', 'chrome', 'chrome');
const WINDOWS_BINARY = path.join('Chrome-bin', 'chrome.exe');
// The Windows installer keeps the browser as a 7z resource; newer builds store it uncompressed.
const INSTALLER_ARCHIVES = ['CHROME.7Z', 'CHROME.PACKED.7Z'];

const debUrl = (version) =>
  `https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${version}-1_amd64.deb`;

const byVersionDesc = (a, b) => b.localeCompare(a, undefined, { numeric: true });

// Every stable release Google has published, from its official version-history API.
async function fetchHistory(platform = 'linux') {
  let res;
  try {
    res = await fetch(historyUrl(platform));
  } catch {
    throw new Error("Could not reach Google's Chrome version list. Check the network or proxy, then try again.");
  }
  if (!res.ok) throw new Error(`Chrome version list returned ${res.status}`);
  const body = await res.json();
  return (body.versions || []).map((v) => v.version);
}

// Google keeps .deb files for only some builds, so each version is checked before it is offered.
// Some CDNs reject HEAD, so a one-byte ranged GET is the fallback.
async function probeDeb(version) {
  try {
    const res = await fetch(debUrl(version), { method: 'HEAD' });
    if (res.status === 200) return true;
  } catch {
    return false;
  }
  try {
    const res = await fetch(debUrl(version), { headers: { Range: 'bytes=0-0' } });
    return res.status === 200 || res.status === 206;
  } catch {
    return false;
  }
}

// Resumes a partial file when the server supports ranges, so a dropped connection does not restart a 140 MB download.
async function downloadTo(version, dest, onProgress) {
  const have = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
  const res = await fetch(debUrl(version), { headers: have ? { Range: `bytes=${have}-` } : {} });
  if (res.status === 416) {
    fs.rmSync(dest, { force: true });
    throw new Error(`Chrome ${version} partial download was invalid; try again`);
  }
  if (!res.ok) throw new Error(`Chrome ${version} download returned ${res.status}`);

  const resumed = res.status === 206;
  const total = (resumed ? have : 0) + (Number(res.headers.get('content-length')) || 0);
  const out = fs.createWriteStream(dest, { flags: resumed ? 'a' : 'w' });
  let downloaded = resumed ? have : 0;
  for await (const chunk of res.body) {
    downloaded += chunk.length;
    if (!out.write(chunk)) await once(out, 'drain');
    onProgress(downloaded, total);
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
}

async function unpackDeb(debPath, dir) {
  try {
    await execFileAsync('dpkg-deb', ['-x', debPath, dir]);
    return;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // Fedora, Arch and others have no dpkg-deb; a .deb is an ar archive with a tar payload.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'morph-deb-'));
  try {
    try {
      await execFileAsync('ar', ['x', debPath], { cwd: tmp });
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error('dpkg-deb or ar is needed to unpack Chrome on Linux');
      throw err;
    }
    const data = fs.readdirSync(tmp).find((name) => name.startsWith('data.tar.'));
    if (!data) throw new Error('the Chrome package has no data archive');
    const kind = data.endsWith('.xz') ? 'tarxz'
      : data.endsWith('.gz') ? 'targz'
        : data.endsWith('.zst') ? 'tarzst'
          : null;
    if (!kind) throw new Error(`unsupported Chrome package compression: ${data}`);
    await extractArchive(path.join(tmp, data), kind, dir, 'linux');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Asks Google's update server (the one Chrome itself uses) for the newest stable build of one
// major. This is the same version pinning that enterprise policy uses, so every answer is an
// official signed installer on dl.google.com. A major the server no longer serves yields null.
async function lookupWindowsBuild(major, fetchImpl = fetch) {
  const body = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<request protocol="3.0" updater="Omaha" ismachine="0" installsource="ondemandcheckforupdate">'
    + '<os platform="win" version="10.0" arch="x64"/>'
    + `<app appid="${CHROME_APP_ID}" version="" nextversion="" ap="x64-stable-multi-chrome" lang="en">`
    + `<updatecheck targetversionprefix="${major}."/></app></request>`;
  let res;
  try {
    // A stalled request must not hold the whole version list; it is retried instead.
    res = await fetchImpl(OMAHA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body,
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error("Could not reach Google's update server. Check the network or proxy, then try again.");
  }
  if (!res.ok) throw new Error(`Google's update server returned ${res.status}`);
  return parseOmahaResponse(await res.text(), major);
}

function parseOmahaResponse(xml, major) {
  const text = String(xml || '');
  if (!/<updatecheck[^>]*status="ok"/.test(text)) return null;
  const version = (/<manifest[^>]*\bversion="([^"]+)"/.exec(text) || [])[1];
  const pkg = /<package\b([^>]*)\/?>/.exec(text);
  if (!version || !pkg || !VERSION_DIR_RE.test(version) || version.split('.')[0] !== String(major)) return null;
  const attr = (name) => (new RegExp(`\\b${name}="([^"]*)"`).exec(pkg[1]) || [])[1];
  const name = attr('name');
  const sha256 = attr('hash_sha256');
  if (!name || !/^[\w.-]+\.exe$/.test(name) || !/^[0-9a-f]{64}$/i.test(sha256 || '')) return null;
  const bases = [...text.matchAll(/<url codebase="([^"]+)"/g)].map((m) => m[1]);
  const base = bases.find((url) => url.startsWith('https://dl.google.com/')) || bases.find((url) => url.startsWith('https://'));
  if (!base) return null;
  return { version, url: base + name, sha256: sha256.toLowerCase(), size: Number(attr('size')) || 0 };
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Downloads the installer and checks it against the hash Google's update server published.
async function downloadInstaller(version, dest, onProgress, build) {
  await downloadFile(build.url, dest, { onProgress });
  if (await sha256File(dest) !== build.sha256) {
    fs.rmSync(dest, { force: true });
    throw new Error(`Chrome ${version} download is corrupted (hash mismatch); try again`);
  }
}

// Windows ships bsdtar as System32\tar.exe, which reads 7z. A GNU tar earlier on PATH cannot.
function windowsTar() {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(system) ? system : 'tar';
}

// Takes the browser out of the installer without running it, so nothing is installed system-wide
// and every version can live side by side.
async function unpackInstaller(installer, dir) {
  const resource = listResources(installer).find((entry) => INSTALLER_ARCHIVES.includes(String(entry.name).toUpperCase()));
  if (!resource) throw new Error('the Chrome installer has no browser archive');
  const archive = `${installer}.7z`;
  try {
    await extractResource(installer, resource, archive);
    await execFileAsync(windowsTar(), ['-xf', archive, '-C', dir], { timeout: 600000 });
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

// Linux builds come from Google's .deb pool, each version checked before it is offered.
async function linuxBuilds(fetchVersions, probe) {
  const versions = (await fetchVersions('linux')).sort(byVersionDesc);
  const ok = await mapLimit(versions, PROBE_CONCURRENCY, probe);
  const byMajor = new Map();
  versions.forEach((version, i) => {
    if (!ok[i]) return;
    const major = version.split('.')[0];
    byMajor.set(major, [...(byMajor.get(major) || []), { version }]);
  });
  return byMajor;
}

// Windows builds come from Google's update server, one pinned lookup per recent major.
async function windowsBuilds(fetchVersions, lookup) {
  const versions = await fetchVersions('win64');
  const majors = [...new Set(versions.map((version) => version.split('.')[0]))]
    .filter((major) => MAJOR_RE.test(major))
    .sort((a, b) => Number(b) - Number(a))
    .slice(0, WINDOWS_MAJOR_LIMIT);
  // One dropped request should cost one major, not the whole list, so each lookup is retried once
  // and only a total failure is reported.
  let lastError = null;
  const builds = await mapLimit(majors, LOOKUP_CONCURRENCY, async (major) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await lookup(major);
      } catch (err) {
        lastError = err;
      }
    }
    return undefined;
  });
  if (majors.length && builds.every((build) => build === undefined)) throw lastError;
  const byMajor = new Map();
  majors.forEach((major, i) => {
    if (builds[i]) byMajor.set(major, [builds[i]]);
  });
  return byMajor;
}

// Official Google Chrome builds, one folder per full version in the cache. A major version resolves to its
// newest build that Google still serves. Simultaneous requests for one build share one download.
// Linux x64 and Windows x64 are supported; macOS has no per-version source, so its list is empty.
function createBrowserManager({
  cacheDir,
  platform = process.platform,
  arch = process.arch,
  fetchVersions = fetchHistory,
  probe = probeDeb,
  lookup = lookupWindowsBuild,
  download,
  unpack,
  onProgress = () => {},
}) {
  const windows = platform === 'win32';
  const supported = arch === 'x64' && (platform === 'linux' || windows);
  const CHROME_BINARY = windows ? WINDOWS_BINARY : LINUX_BINARY;
  const packageExt = windows ? '.exe' : '.deb';
  const fetchPackage = download || (windows ? downloadInstaller : downloadTo);
  const unpackPackage = unpack || (windows ? unpackInstaller : unpackDeb);
  const inflight = new Map();
  let available = null; // Map: major -> available builds ({ version, ... }), newest first

  async function loadAvailable() {
    if (!available) {
      available = (async () => {
        if (!supported) return new Map();
        return windows ? windowsBuilds(fetchVersions, lookup) : linuxBuilds(fetchVersions, probe);
      })();
      // A failed lookup (for example, offline) is retried on the next request instead of being cached.
      available.catch(() => { available = null; });
    }
    return available;
  }

  async function listVersions() {
    const majors = [...(await loadAvailable()).keys()];
    return majors.sort((a, b) => Number(b) - Number(a));
  }

  async function installVersion(build) {
    const { version } = build;
    const dir = path.join(cacheDir, version);
    const packagePath = path.join(cacheDir, `${version}${packageExt}`);
    fs.mkdirSync(cacheDir, { recursive: true });

    if (!fs.existsSync(packagePath)) {
      const partPath = `${packagePath}.part`;
      await fetchPackage(version, partPath, (downloaded, total) => onProgress({ version, downloaded, total }), build);
      fs.renameSync(partPath, packagePath);
    }

    // Unpack into a staging folder and rename it only when complete, so an interrupted unpack never looks installed.
    const staging = `${dir}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    await unpackPackage(packagePath, staging);
    if (!fs.existsSync(path.join(staging, CHROME_BINARY))) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw new Error(`the Chrome ${version} package did not contain the browser`);
    }
    fs.renameSync(staging, dir);
    fs.rmSync(packagePath, { force: true });
    return path.join(dir, CHROME_BINARY);
  }

  // A build already unpacked in the cache is used as is: starting a profile must not depend on
  // Google being reachable.
  function installedForMajor(major) {
    if (!fs.existsSync(cacheDir)) return null;
    return fs.readdirSync(cacheDir)
      .filter((name) => VERSION_DIR_RE.test(name) && name.split('.')[0] === major)
      .sort(byVersionDesc)
      .map((name) => path.join(cacheDir, name, CHROME_BINARY))
      .find((exe) => fs.existsSync(exe)) || null;
  }

  async function ensureBrowser(major) {
    if (!MAJOR_RE.test(major)) throw new Error(`invalid Chromium version: ${major}`);
    const cached = installedForMajor(major);
    if (cached) return cached;
    const hits = (await loadAvailable()).get(major);
    if (!hits) throw new Error(`no Chromium ${major} build is available for this system`);

    const build = hits[0];
    const { version } = build;
    const exe = path.join(cacheDir, version, CHROME_BINARY);
    if (fs.existsSync(exe)) return exe;

    if (!inflight.has(version)) {
      inflight.set(version, installVersion(build).finally(() => inflight.delete(version)));
    }
    return inflight.get(version);
  }

  function listInstalled() {
    if (!fs.existsSync(cacheDir)) return [];
    return fs.readdirSync(cacheDir)
      .filter((name) => VERSION_DIR_RE.test(name) && fs.existsSync(path.join(cacheDir, name, CHROME_BINARY)))
      .sort(byVersionDesc);
  }

  function removeInstalled(version) {
    if (!VERSION_DIR_RE.test(version)) throw new Error(`invalid build version: ${version}`);
    if (inflight.has(version)) throw new Error(`Chrome ${version} is still downloading`);
    fs.rmSync(path.join(cacheDir, version), { recursive: true, force: true });
  }

  return { listVersions, ensureBrowser, listInstalled, removeInstalled };
}

module.exports = { createBrowserManager, parseOmahaResponse, lookupWindowsBuild, MAJOR_RE };
