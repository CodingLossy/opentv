# Installed desktop checks

Use Node 24, `npm ci --include=optional` and `npm --prefix desktop ci` at the repository root. Use a disposable, logged-in OS account with no existing installation, OpenTV data, credentials or MCP host configuration. Keep the screen unlocked. Each upgrade needs a fresh snapshot. NSIS modifies the current user's registry and shortcuts and can terminate running copies. The installer driver refuses an existing Windows installation. The upgrade driver also refuses existing default project and configuration directories. Restore the snapshot after every run, including a failure.

## Candidates

The [candidate workflow](../../.github/workflows/desktop-candidate.yml) runs Playwright against the installed app. For a local run use the candidate checkout and set `OPENTV_API_ENV=test` only for a test API build. For a production API build on the test update channel, set `OPENTV_UPDATE_CHANNEL=test` so the tests use the isolated production profile. Example commands assume the installer is in `desktop/release`.

On the Mac mini use the native architecture of Node and Xcode Command Line Tools.

```sh
export OPENTV_DISPOSABLE_USER=1
node desktop/e2e/install.mjs desktop/release/*-mac-arm64.dmg
```

On remote Windows use an interactive PowerShell 7 desktop as a standard user. Repeat with the affected user's locale, drive and TEMP policy when investigating OPEND-7306.

```powershell
$env:OPENTV_DISPOSABLE_USER = '1'
$env:OPENTV_REQUIRE_NSIS_LOG = '1'
$installer = Get-ChildItem -File desktop/release/*-setup.exe
node desktop/e2e/install.mjs $installer.FullName
```

The macOS driver attaches the DMG read-only, copies the app with ditto, detaches before launch and replaces the bundle after quit. Windows uses a Chinese path with spaces for the install and TEMP, omits /D on both reinstalls, checks shortcut targets and uninstall registration, and invokes the real uninstaller. It reports a warning if the shell has not indexed the AUMID. The driver verifies a real project ID, canvas edit and locale after replacement and on disk after removal. Updater cache, launcher and Codex reference presence are observations. No cleanup of external user data is attempted.

GitHub Actions automatically checks offline Sculta on the first non-public Windows install. To reproduce locally, run the same command with `--offline-sculta` in an elevated disposable session. The driver needs Windows Firewall and an initially reachable github.com TCP port 443. A separate control executable checks connectivity before and after outbound blocking. Rules cover the installer and OpenTV before installation, then all other installed executables before launch. Electron runs the sidecar and the bundled Sculta CLI. The driver restricts the app PATH to System32, checks that installed Electron cannot connect externally, and uses loopback to build the street lamp and render an isometric view. It removes the rules before the existing overwrite tests.

Inspect `sculta/smoke.log`, the GLB and PNG in `desktop-e2e-Windows-x64`. Match the installer SHA-256 and version to the candidate. Check the NSIS reports for uninstall status. A hosted runner cannot establish real GPU or third-party antivirus compatibility.

For a non-public Windows build the first install also tests rollback before launch. The driver locks `resources/app.asar` against renames, runs one copy of the installed uninstaller with `--updated` and stops after NSIS aborts. This simulates cancelling further retries. It verifies the installation, both HKCU commands and the merged HKCR view, then the smoke test launches the restored app. To run just the rollback check on an existing disposable per-user install, use `pwsh -File desktop/e2e/windows.ps1 Rollback -Root "<install directory>" -Report "<existing report directory>"` with the app closed.

For executable deletion tests, use a fresh per-user install for each case, close the app and set both Windows flags above. Run `pwsh -File desktop/e2e/windows.ps1 Uninstall -Root "<install directory>" -Report "<existing report directory>"` with one of these options.

- `-ReadOnlyExecutable` sets the read-only bit and requires a clean uninstall.
- `-ExecutableLock Transient` denies delete sharing until three seconds after the first failed delete and requires a clean uninstall.
- `-ExecutableLock Persistent` holds the handle until exit. Expect `executable-delete-timeout`, exit 0 and only `OpenTV.exe` left in the install directory. This documents the existing limitation. Restore the disposable snapshot before the next case.

For scope changes use a fresh Windows VM snapshot for **each** case. Run PowerShell 7 elevated as the same disposable user for both installs. Use the installer from the revision under test and set `$env:OPENTV_UPDATE_CHANNEL = 'test'` for a candidate. The driver leaves the machine installation in place for inspection. Restore the snapshot afterwards.

```powershell
$env:OPENTV_DISPOSABLE_USER = '1'
$installer = Get-ChildItem -File desktop/release/*-setup.exe
pwsh -File desktop/e2e/windows.ps1 Migrate -Root "$env:LOCALAPPDATA\OpenTV old" -Installer $installer.FullName -Fixture DeepLink
```

Use `Clean` for an ordinary switch, `DeepLink` to append an argument to the project command, or `Update` to change the update executable. Each case installs per user and then for all users in a different directory. `MissingOwner` starts with orphaned HKCU commands and no installation record. The driver checks both new HKLM commands, preservation of only the expected HKCU overrides and the resulting HKCR commands.

For Linux run `npm --prefix desktop run smoke:linux` on a packaged tree. Add `-- --missing` on a host without system FFmpeg. To run just one spec against an existing install, set `OPENTV_E2E_EXE` to the absolute executable and run `npm --prefix desktop run test:e2e -- shell.spec.mjs`. Installation, canvas, packaged and post-upgrade launches use Chromium CDP on loopback. Only the native shell spec needs Electron's Node inspector to mock dialogs and operate menus. It runs the installed ASAR and sidecar files in a temporary directory with the pinned development Electron. The installed binary and its fuses stay intact. The suite uses a separate home for each test, serial launches and real Electron IPC. It intercepts login before authorization, blocks external Chromium DNS and uses a local generation service. Second launch must restore the same visible, non-minimized window. Verify foreground focus on an interactive desktop. The native dialog tests inspect parameters. The candidate environment test suppresses OS relaunch and starts the next process with Playwright.

Reports go to `.e2e-artifacts/desktop` or `OPENTV_E2E_REPORTS`. Inspect `junit.xml`, `html/index.html` and failed traces with `desktop/node_modules/.bin/playwright show-trace <trace.zip>`. Treat traces as private. For NSIS read `nsis.jsonl` for free space, write probe, exit status and stage markers. The pinned builder requires a custom makensis for LogSet. The included hooks record bounded stages only with `OPENTV_NSIS_DIAGNOSTICS=1` in the test installer process. A failure before init may have no markers. Do not require markers from older releases.

## Previous release to candidate

[Desktop install check](../../.github/workflows/desktop-install-check.yml) is a separate read-only workflow on main or a protected release tag for Windows x64 and macOS arm64 and x64. An omitted Intel candidate runs the public installer check only on Intel. The public 0.1.2 check keeps one event stream open during the health request and omits the storage manifest added in 0.1.3. All candidates and newer releases require eight streams and layout.json. With no candidate ID it verifies the public stable installer against the GitHub release SHA-256 and OS signature, installs it and runs the compatible packaged spec. For a pre-release rehearsal, select the same protected tag and supply its completed Desktop candidates run ID, choose restart or quit and optionally select the legacy Mac bundle name. Use signed prod API packages with a strictly higher stable version. No signing, publication or channel writes occur.

```sh
gh workflow run desktop-install-check.yml --ref main
gh workflow run desktop-install-check.yml --ref "$tag" -f candidate_run=RUN_ID -f mode=restart -f legacy=true
```

For local rehearsal verify the previous public installer checksum and signature first. Unpack the trusted candidate artifact into one directory per architecture, including `candidate-api-env.txt`, the generated latest YML, ZIP or setup EXE and its blockmap. Keep the previous blockmap alongside the baseline when available. Allow loopback and block external network access during the exercise, including for children launched by Explorer or ShipIt. Keep telemetry disabled. Use a clean snapshot with the disposable flag above and **unset** `OPENTV_REQUIRE_NSIS_LOG`.

```sh
# Mac mini. Repeat without --legacy and repeat with quit on separate snapshots.
node desktop/e2e/upgrade.mjs baseline/OpenDesign-TV-0.1.1-mac-arm64.dmg candidate/mac restart --legacy
```

```powershell
Remove-Item Env:OPENTV_REQUIRE_NSIS_LOG -ErrorAction SilentlyContinue
node desktop/e2e/upgrade.mjs baseline/OpenDesign-TV-0.1.1-win-x64-setup.exe candidate/win restart
```

The controller attaches over Chromium CDP. It uses OpenSSL on PATH to generate a one-day certificate and pins its public key for the baseline process only. Chromium maps the stable update host to loopback. The OS trust store, updater URL policy and installed bundle stay intact. The baseline passes `--user-data-dir` to enable Chromium's SPKI exception. Electron overrides that path. The baseline and candidate share the disposable account's real profile at `~/Library/Application Support/OpenTV` or the Windows roaming ApplicationData known folder under `OpenTV`. The driver rejects existing profiles before installation. Restore the clean snapshot between runs. Windows UI Automation and Macs with Accessibility permission check a real 503 and its native error dialog, then serve the size- and SHA-512-verified candidate and select Later. After verifying the old version and saved project, restart uses the in-app notice on 0.1.3 and the native restart dialog on 0.1.2.

On Macs without Accessibility permission the controller uses two automatic startup checks, first offline (503) and then online. It verifies the candidate version on the in-app notice and clicks Restart or Later. Older releases through 0.1.2 only support native restart. For these releases the hosted workflow explicitly allows quit-only coverage with `--allow-legacy-quit`, verifies the staged ShipIt request, and records the missing restart check in the job summary and `upgrade.json`. Local restart runs require Accessibility for those releases. No run changes TCC permissions.

Restart requires an OS-visible window owned by the installed executable, a new sidecar process, the target version and the original canvas via that sidecar. It never launches a replacement on the restart path. The quit branch checks for no runtime and opens the upgraded app itself. Windows waits for the staged installer to exit and verifies resources, registration and shortcuts before launching. Read `upgrade.json` for full and range request counts. Windows requires range requests totaling fewer bytes than the installer, with no full fallback. If the previous blockmap is missing, the controller derives it from the verified setup EXE in a temporary directory. A fresh Mac DMG installation lacks the cached updater ZIP and can use a full transfer.

The UI and installation scripts use the same application ID as the build. App restarts can lose environment overrides. Keep production workstations out of this workflow. See [desktop parity](../../docs/qa/desktop-parity.md) for OS interactions, real accounts and notification checks.
