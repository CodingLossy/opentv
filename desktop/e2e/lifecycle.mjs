import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BRAND } from '../../shared/brand.ts';

export const json = async file => JSON.parse(await readFile(file, 'utf8'));
export async function until(check, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await check(); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(500);
    }
  }
}

// Use build inputs, before the fixture deliberately flips the runtime API environment.
export function profilePaths(home, apiEnv, updateChannel) {
  const root = join(home, '.opentv');
  const isolated = apiEnv === 'test' || updateChannel === 'test';
  const runtimeHome = isolated ? join(root, 'desktop-candidate', apiEnv === 'test' ? 'test' : 'prod') : root;
  return {
    config: join(isolated ? runtimeHome : home, 'config.json'),
    runtime: join(runtimeHome, 'runtime.json'),
  };
}

export function readRuntime(file, origin) {
  return until(async () => {
    const current = await json(file);
    assert.equal(current.origin, origin);
    assert.equal(current.managedBy, 'desktop-sidecar');
    assert.ok(Number.isInteger(current.pid) && current.pid > 0);
    return current;
  }, 15_000);
}

export async function verifyInstalledWindow(page, { version, projectsDir, windows, isPublic }) {
  await page.getByTestId('home-view').waitFor();
  const info = await page.evaluate(() => window.__OPENTV_DESKTOP__.getAppInfo());
  assert.equal(info.appVersion, version);
  assert.equal(info.projectsDir, projectsDir);
  // Installed clients expose Chromium only. The driver checks the exact
  // executable and arguments in HKCU and rejects a stale HKLM handler.
  if (windows && !isPublic) windows('VerifyProtocol');
}

export async function tempDirectory(prefix, parent = tmpdir()) {
  // Node resolves symlinks in the packaged server path (e.g. macOS /var).
  return mkdtemp(join(await realpath(parent), prefix));
}

// The signed updater intentionally refuses a Mac app launched from tmpdir.
// The caller enforces a disposable OS account before creating this workspace.
export async function installationDirectory(platform = process.platform, home = homedir()) {
  if (platform !== 'darwin') return tempDirectory('otv-');
  const apps = join(home, 'Applications');
  await mkdir(apps, { recursive: true });
  return tempDirectory('otv-', apps);
}

export function mediaEnv(home, platform = process.platform, env = process.env) {
  const result = { HOME: home, PATH: '' };
  if (platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (env[key]) result[key] = env[key];
    }
  }
  return result;
}

export async function installMacBundle(mount, parent, { legacy, root, overwrite }, run = execFileSync) {
  const apps = (await readdir(mount, { withFileTypes: true })).filter(entry => entry.name.endsWith('.app'));
  assert.ok(apps.length === 1 && apps[0].isDirectory(), 'Expected one app bundle on the disk image');
  const name = apps[0].name;
  assert.ok(name === BRAND.internal.macBundleBaseName + '.app' || BRAND.legacy.macBundleNames.includes(name),
    'Unexpected app bundle on the disk image');
  // A manual overwrite must retain the original destination even if the DMG changed names.
  const target = root ?? join(parent, legacy ? 'OpenTV.app' : name);
  if (overwrite) await rm(target, { recursive: true });
  run('ditto', [join(mount, name), target]);
  return target;
}

export async function detach(mount, run = execFileSync, pause = sleep) {
  for (let i = 0; i < 3; i++) {
    try { return run('hdiutil', ['detach', mount], { timeout: 15_000 }); }
    catch { await pause(500); }
  }
  return run('hdiutil', ['detach', '-force', mount], { timeout: 15_000 });
}

// Both installed versions pin userData and sessionData under Electron's appData.
// Reject even an empty directory or dangling link before touching an installation.
function checkProfile(appData) {
  assert.ok(!lstatSync(join(appData, 'OpenTV'), { throwIfNoEntry: false }), 'Existing OpenTV user data');
}

export function checkWindowsUser(run = execFileSync) {
  const roaming = run('pwsh', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('ApplicationData')"],
    { encoding: 'utf8', timeout: 10_000 }).trimEnd();
  assert.ok(isAbsolute(roaming), 'Could not resolve Windows ApplicationData');
  checkProfile(roaming);
}

export function checkMacUser(home, run = spawnSync) {
  checkProfile(join(home, 'Library/Application Support'));
  const result = run('pgrep', ['-x', 'OpenTV']);
  if (result.error) throw result.error;
  assert.equal(result.status, 1, 'Expected no running OpenTV process');
}

const windowsProcessQuery = pid => [
  "$ErrorActionPreference = 'Stop'",
  `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch [System.ArgumentException] { exit 0 }`,
  '$accessDenied = $false',
  'try { $start = $p.get_StartTime().ToFileTimeUtc().ToString() } catch [System.InvalidOperationException] { exit 0 } catch [System.ComponentModel.Win32Exception] { $e = if ($_.Exception -is [System.ComponentModel.Win32Exception]) { $_.Exception } else { $_.Exception.InnerException }; if ($e.NativeErrorCode -eq 5) { $start = $null; $accessDenied = $true } else { throw } }',
  'try { if ($p.HasExited) { exit 0 } } catch {}',
  'try { $name = $p.ProcessName } catch [System.InvalidOperationException] { exit 0 } catch { $name = $null }',
  'try { $path = $p.MainModule.FileName } catch { $path = $null }',
  '[pscustomobject]@{ pid = $p.Id; startTime = $start; accessDenied = $accessDenied; name = $name; path = $path } | ConvertTo-Json -Compress',
].join('; ');

export function readProcessIdentity(pid, { platform = process.platform, run = spawnSync } = {}) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Expected a positive process ID');
  if (platform === 'win32') {
    const result = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', windowsProcessQuery(pid)], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error('Process lookup failed: ' + (result.stderr?.trim() || 'exit ' + result.status));
    }
    const raw = result.stdout?.trim() ?? '';
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    assert.ok(parsed && typeof parsed === 'object' && parsed.pid === pid, 'Unexpected process lookup payload for PID ' + pid);
    const accessDenied = parsed.accessDenied === true;
    assert.ok(
      (typeof parsed.startTime === 'string' && /^\d+$/.test(parsed.startTime))
      || (parsed.startTime === null && accessDenied),
      'Unexpected process start time for PID ' + pid,
    );
    return {
      pid,
      startTime: parsed.startTime,
      ...(accessDenied ? { accessDenied: true } : {}),
      name: typeof parsed.name === 'string' && parsed.name ? parsed.name : null,
      path: typeof parsed.path === 'string' && parsed.path ? parsed.path : null,
    };
  }
  const result = run('env', ['LC_ALL=C', 'ps', '-o', 'lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  const raw = result.stdout?.trim() ?? '';
  if (result.status === 1 && !raw && !result.stderr?.trim()) return null;
  if (result.status !== 0) {
    throw new Error('Process lookup failed: ' + (result.stderr?.trim() || 'exit ' + result.status));
  }
  if (!raw) return null;
  const match = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.+))?$/.exec(raw);
  assert.ok(match, 'Unexpected process lookup output for PID ' + pid);
  return {
    pid,
    startTime: match[1].replace(/\s+/g, ' '),
    name: match[2]?.trim() || null,
    path: null,
  };
}

export function captureProcessIdentity(pid, options) {
  const identity = readProcessIdentity(pid, options);
  assert.ok(identity && identity.startTime, 'Expected live process identity for PID ' + pid);
  return identity;
}

// Verify the specific OS process instance has exited so PID reuse on Windows
// cannot trigger a false timeout while a genuinely stuck process still fails.
export function assertProcessExited(identity, options = {}) {
  assert.ok(identity && Number.isSafeInteger(identity.pid) && identity.pid > 0 && identity.startTime,
    'Expected a captured process identity');
  const probe = options.probe ?? (id => process.kill(id, 0));
  try {
    probe(identity.pid);
  } catch (error) {
    if (error?.code === 'ESRCH') return null;
    if (error?.code !== 'EPERM') throw error;
  }
  const current = readProcessIdentity(identity.pid, options);
  if (!current) return null;
  if (current.startTime !== null) {
    if (current.startTime !== identity.startTime) return current;
  } else if (current.accessDenied) {
    return current;
  } else {
    assert.fail(`Could not read creation time for PID ${identity.pid}`);
  }
  assert.fail(
    `Previous process PID ${identity.pid} is still alive`
    + ` (name=${current.name ?? identity.name ?? 'unknown'}, startTime=${current.startTime})`,
  );
}
