import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rulesetCases } from './helpers/release-rules.ts';
import { buildCard } from '../scripts/release/feishu-release-card.ts';
import { checkNotes, collectChanges, draftMarker, draftNotes, kindOf, mergedChanges, previousTag, releaseNotes, type Api } from '../scripts/release/draft-notes.ts';
import { inspectRelease } from '../scripts/release/manifest.ts';

const messages = [
  'fix(cli): flush piped output and resolve voices for quick narration (#475)',
  'Block new harness violations on pull requests to main (#458)',
  'ci: refresh README contributor avatars daily from GitHub (#463)',
  'Show an in-app restart notice when a desktop update is ready (#459)',
  'Restore lazy first frames and error recovery for HTTPS and blob video previews (#453)',
  'Bump to 0.1.3-test.3 for the signed test channel (#457)',
  'Merge pull request #12 from someone/branch\n\nAdd <b>shiny</b> --> export presets',
  'Direct push without a pull request',
  'feat(settings): add localized MiniMax H3 system requirements table (#461)\n\n* body line (#999)',
  // A revert of an already listed change appears once, under its own title.
  'fix(cli): flush piped output and resolve voices for quick narration (#475)',
];

test('merged pull requests are read from squash and merge commit messages', () => {
  assert.deepEqual(mergedChanges(messages), [
    { number: 475, title: 'fix(cli): flush piped output and resolve voices for quick narration' },
    { number: 458, title: 'Block new harness violations on pull requests to main' },
    { number: 463, title: 'ci: refresh README contributor avatars daily from GitHub' },
    { number: 459, title: 'Show an in-app restart notice when a desktop update is ready' },
    { number: 453, title: 'Restore lazy first frames and error recovery for HTTPS and blob video previews' },
    { number: 457, title: 'Bump to 0.1.3-test.3 for the signed test channel' },
    { number: 12, title: 'Add bshiny/b export presets' },
    { number: 461, title: 'feat(settings): add localized MiniMax H3 system requirements table' },
  ]);
});

test('pull request titles are sorted into features, fixes and internal changes', () => {
  assert.equal(kindOf('fix(cli): flush piped output'), 'fix');
  assert.equal(kindOf('Restore lazy first frames'), 'fix');
  assert.equal(kindOf('Fix stalled OpenDesign sign-in'), 'fix');
  assert.equal(kindOf('ci: refresh README contributor avatars'), 'internal');
  assert.equal(kindOf('docs: use OpenTV branding'), 'internal');
  assert.equal(kindOf('Bump to 0.1.3-test.3 for the signed test channel'), 'internal');
  assert.equal(kindOf('feat(settings): add localized table'), 'feature');
  assert.equal(kindOf('Show an in-app restart notice'), 'feature');
  // "Fixture" and "Restored" style words must not be mistaken for fixes.
  assert.equal(kindOf('Fixtures for the gallery'), 'feature');
});

test('the previous tag is the newest earlier publication in the same channel only', () => {
  const releases = [
    { tag_name: 'v0.1.0', prerelease: false, draft: false },
    { tag_name: 'v0.1.1', prerelease: false, draft: false },
    { tag_name: 'v0.1.2', prerelease: false, draft: false },
    { tag_name: 'v0.1.3-test.1', prerelease: true, draft: false },
    { tag_name: 'v0.1.3-test.3', prerelease: true, draft: false },
    { tag_name: 'v0.1.3', prerelease: false, draft: true },
    { tag_name: 'v0.1.3-test.4', prerelease: true, draft: true },
    { tag_name: 'v0.1.5', prerelease: false, draft: false },
    { tag_name: 'not-a-tag', prerelease: false, draft: false },
  ];
  // Stable notes cover everything since the last stable release, not since a test build.
  assert.equal(previousTag('v0.1.4', releases), 'v0.1.2');
  assert.equal(previousTag('0.1.4-test.1', releases), 'v0.1.3-test.3');
  assert.equal(previousTag('v0.1.3-test.2', releases), 'v0.1.3-test.1');
  assert.equal(previousTag('v0.1.0', releases), undefined);
  const newerStable = [...releases, { tag_name: 'v0.1.3', prerelease: false, draft: false }];
  assert.equal(previousTag('v0.1.4-test.0', newerStable), 'v0.1.3-test.3');
  // A test-channel release without a version suffix still compares against the newest test build.
  assert.equal(previousTag('v0.1.4', releases, true), 'v0.1.3-test.3');
  assert.equal(previousTag('v0.1.4', releases, false), 'v0.1.2');
});

test('the generated draft is bilingual, keeps internal changes out of sight and never feeds the Feishu card', () => {
  const draft = draftNotes('v0.1.4', mergedChanges(messages), { from: 'v0.1.2', to: 'b1b2bc43a0f1' });
  assert.ok(draft.startsWith(draftMarker + '\n'));
  for (const heading of ["## What's new", '### Fixes', '## 中文说明', '### 新功能与改进', '#### 问题修复']) {
    assert.ok(draft.includes('\n' + heading + '\n'), heading);
  }
  assert.match(draft, /8 pull requests merged between v0\.1\.2 and b1b2bc43a0f1/);
  const [english, chinese] = draft.split('## 中文说明');
  for (const part of [english, chinese]) {
    const [features, fixes] = part.split(/#+ (?:Fixes|问题修复)\n/);
    assert.match(features, /^- Show an in-app restart notice when a desktop update is ready \(#459\)$/m);
    assert.match(features, /^- Add localized MiniMax H3 system requirements table \(#461\)$/m);
    assert.match(fixes, /^- Flush piped output and resolve voices for quick narration \(#475\)$/m);
    assert.match(fixes, /^- Restore lazy first frames .* \(#453\)$/m);
    assert.doesNotMatch(part.split('<!-- Internal')[0], /#463|#457/);
  }
  assert.match(draft, /<!-- Internal changes[^]*- ci: refresh README contributor avatars daily from GitHub \(#463\)[^]*-->\n$/);
  assert.equal(draft.match(/-->/g)?.length, draft.match(/<!--/g)?.length);
  // Unedited drafts have no bold leads or summary, so the card links to the full notes only.
  const manifest = inspectRelease(JSON.parse(readFileSync(new URL('./fixtures/release-v0.1.1.json', import.meta.url), 'utf8')));
  const [first] = buildCard(manifest, true, draft).card.body.elements;
  assert.ok('content' in first);
  assert.equal(first.content, '**本次更新**\n[查看完整说明](https://github.com/nexu-io/opentv/releases/tag/v0.1.1)');
});

test('the generated draft states the packaged macOS minimum in both languages', () => {
  const config = readFileSync(new URL('../desktop/electron-builder.yml', import.meta.url), 'utf8');
  const minimum = /minimumSystemVersion: "([\d.]+)"/.exec(config)?.[1];
  assert.ok(minimum);
  const draft = draftNotes('v0.1.17', [], { from: 'v0.1.16', to: 'main' });
  for (const part of draft.split('## 中文说明')) assert.ok(part.includes(`macOS ${minimum}`));
});

test('changes are collected from the compare API between the previous release and the candidate', () => {
  const calls: string[] = [];
  const api: Api = (path, jq) => {
    calls.push(path + ' ' + jq);
    if (path.startsWith('releases')) return JSON.stringify({ tag_name: 'v0.1.2', prerelease: false, draft: false }) + '\n';
    return messages.slice(0, 2).map(m => JSON.stringify(m)).join('\n');
  };
  const sha = 'a'.repeat(40);
  const result = collectChanges('v0.1.4', sha, api);
  assert.equal(result.from, 'v0.1.2');
  assert.deepEqual(result.changes.map(c => c.number), [475, 458]);
  assert.deepEqual(calls, [
    'releases?per_page=100 .[] | {tag_name, prerelease, draft}',
    `compare/v0.1.2...${sha}?per_page=100 .commits[].commit.message | tojson`,
  ]);
  assert.equal(collectChanges('v0.1.4', sha, api, 'v0.1.1').from, 'v0.1.1');
  assert.throws(() => collectChanges('v0.1.0', 'main', () => ''), /No earlier release/);
});

test('generated titles cannot become Feishu highlights even when published unedited', () => {
  const titles = [
    'feat: **Preview** now works (#123)', 'fix: **Crash** on launch (#124)', '`code` lead and _emphasis_ (#125)',
    '[Link](https://example.org) title (#126)',
  ];
  const draft = draftNotes('v0.1.4', mergedChanges(titles), { from: 'v0.1.2', to: 'abc' });
  assert.match(draft, /^- \\\*\\\*Preview\\\*\\\* now works \(#123\)$/m);
  const manifest = inspectRelease(JSON.parse(readFileSync(new URL('./fixtures/release-v0.1.1.json', import.meta.url), 'utf8')));
  const [first] = buildCard(manifest, true, draft).card.body.elements;
  assert.ok('content' in first);
  assert.equal(first.content, '**本次更新**\n[查看完整说明](https://github.com/nexu-io/opentv/releases/tag/v0.1.1)');
});

test('stable publication requires edited release notes', () => {
  const notes = '## What\'s new\n\n- **Faster exports.**';
  assert.throws(() => checkNotes(undefined, { publish: true, prerelease: false }), /notes_path/);
  assert.throws(() => checkNotes('  \n', { publish: true, prerelease: false }), /notes_path/);
  // A file with only hidden comments, such as the runbook's feishu-summary example, shows nothing on GitHub.
  const hidden = '<!-- feishu-summary -->\n<!--\n- 画布支持一次生成多张图片。\n-->\n<!-- /feishu-summary -->\n';
  assert.throws(() => checkNotes(hidden, { publish: true, prerelease: false }), /visible/);
  assert.throws(() => checkNotes('<!-- a -->\n \n<!-- b\nc -->', { publish: true, prerelease: false }), /visible/);
  assert.doesNotThrow(() => checkNotes(hidden + '\n## Fixes\n\n- **Faster exports.**', { publish: true, prerelease: false }));
  assert.throws(() => checkNotes(draftMarker + '\n' + notes, { publish: true, prerelease: true }), /draft marker/);
  assert.throws(() => checkNotes(draftMarker + '\n' + notes, { publish: true, prerelease: false }), /draft marker/);
  // Drafts are reviewed on GitHub before anyone publishes them.
  assert.doesNotThrow(() => checkNotes(undefined, { publish: false, prerelease: false }));
  assert.doesNotThrow(() => checkNotes(draftMarker, { publish: false, prerelease: false }));
  // Test builds may still publish without notes, as before.
  assert.doesNotThrow(() => checkNotes(undefined, { publish: true, prerelease: true }));
  assert.doesNotThrow(() => checkNotes(notes, { publish: true, prerelease: false }));
  // The checked-in notes for earlier releases pass unchanged.
  for (const version of ['v0.1.1', 'v0.1.2']) {
    const file = readFileSync(new URL(`../docs/release-notes/${version}.md`, import.meta.url), 'utf8');
    assert.doesNotThrow(() => checkNotes(file, { publish: true, prerelease: false }), version);
  }
});

test('draft releases fall back to generated notes and only attach a non-empty file', () => {
  const sha = 'b'.repeat(40);
  const warnings: string[] = [];
  const io = (api: Api, blob = '') => ({ readBlob: () => blob, api, warn: (m: string) => warnings.push(m) });
  const api: Api = path => path.startsWith('releases')
    ? JSON.stringify({ tag_name: 'v0.1.2', prerelease: false, draft: false })
    : messages.map(m => JSON.stringify(m)).join('\n');
  const options = { publish: false, prerelease: false, tag: 'v0.1.4', sha };
  const draft = releaseNotes(options, io(api));
  // Test-channel drafts compare against the newest test build, even for unsuffixed versions.
  const channelApi: Api = path => path.startsWith('releases')
    ? [{ tag_name: 'v0.1.2', prerelease: false, draft: false }, { tag_name: 'v0.1.3-test.3', prerelease: true, draft: false }]
      .map(r => JSON.stringify(r)).join('\n')
    : (assert.match(path, /^compare\/v0\.1\.3-test\.3\.\.\./), '');
  assert.match(releaseNotes({ ...options, prerelease: true }, io(channelApi)) ?? '', /between v0\.1\.3-test\.3 and/);
  assert.equal(draft, draftNotes('v0.1.4', mergedChanges(messages), { from: 'v0.1.2', to: sha.slice(0, 12) }));
  // A checked-in file always wins and is never replaced by a generated draft.
  assert.equal(releaseNotes({ ...options, notesPath: 'docs/release-notes/v0.1.4.md' }, io(api, '# Notes\n')), '# Notes\n');
  // Direct publication never invents notes.
  assert.equal(releaseNotes({ ...options, publish: true, prerelease: true }, io(api)), undefined);
  assert.throws(() => releaseNotes({ ...options, publish: true }, io(api)), /notes_path/);
  // API failures leave the draft empty with a warning instead of blocking it.
  assert.equal(releaseNotes(options, io(() => { throw new Error('HTTP 502'); })), undefined);
  assert.deepEqual(warnings, ['Could not generate draft release notes: HTTP 502']);

  const workflow = readFileSync(new URL('../.github/workflows/desktop-release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /if \[\[ -s "\$RUNNER_TEMP\/notes\.md" \]\]; then notes=\(--notes-file "\$RUNNER_TEMP\/notes\.md"\); fi/);
});

test('test publication lists same-channel changes and rejects a substituted tag or commit before downloading', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = 'nexu-io/opentv';
  const sha = 'a'.repeat(40);
  const run = {
    id: 123, path: '.github/workflows/desktop-candidate.yml', event: 'workflow_dispatch', head_branch: 'v0.1.4-test.1',
    run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'success', head_repository: { full_name: repo },
  };
  const mac = { conclusion: 'success', steps: [{ name: 'Sign and notarize macOS app and DMG', conclusion: 'success' }] };
  const win = { conclusion: 'success', steps: [{ name: 'Verify NSIS installer and every installed Windows executable and DLL', conclusion: 'success' }] };
  const log = join(dir, 'calls.log');
  // Stop at the candidate download, which runs after the notes are prepared.
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  ${rulesetCases}
  *"/runs/123/jobs"*) echo '${JSON.stringify({ jobs: [mac, mac, win] })}' ;;
  *"/runs/123") echo '${JSON.stringify(run)}' ;;
  *"/git/ref/tags/v0.1.4-test.1"*) echo '{"object":{"sha":"${sha}","type":"commit"}}' ;;
  *"--paginate repos/${repo}/releases"*) echo '{"tag_name":"v0.1.3-test.3","prerelease":true,"draft":false}' ;;
  *"--paginate repos/${repo}/compare/v0.1.3-test.3...${sha}"*) echo '"Show a restart notice (#459)"' ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  const prepare = (env: Record<string, string>) => spawnSync(process.execPath, ['scripts/release/prepare-draft.ts'], {
    encoding: 'utf8', env: {
      PATH: `${dir}:/usr/bin:/bin`, RUNNER_TEMP: dir, CANDIDATE_RUN_ID: '123', GITHUB_REPOSITORY: repo,
      GITHUB_REF: 'refs/tags/v0.1.4-test.1', GITHUB_SHA: sha, GITHUB_REF_PROTECTED: 'true', RELEASE_TAG: 'v0.1.4-test.1', PRERELEASE: 'true',
      DRY_RUN: 'true', ...env,
    },
  });
  const draft = prepare({});
  assert.notEqual(draft.status, 0);
  assert.match(readFileSync(log, 'utf8'), /run download 123/);
  const notes = readFileSync(join(dir, 'notes.md'), 'utf8');
  assert.ok(!notes.includes(draftMarker));
  assert.match(notes, /^- Show a restart notice \(#459\)$/m);

  rmSync(join(dir, 'notes.md'));
  writeFileSync(log, '');
  assert.match(prepare({ GITHUB_SHA: 'b'.repeat(40) }).stderr, /Candidate commit/);
  writeFileSync(log, '');
  const stable = prepare({ RELEASE_TAG: 'v0.1.4', PRERELEASE: 'false' });
  assert.notEqual(stable.status, 0);
  assert.match(stable.stderr, /channel or protection mismatch/);
  assert.equal(readFileSync(log, 'utf8'), '');
});
