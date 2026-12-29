// Draft release notes from the pull requests merged since the previous release.
//
//   node scripts/release/draft-notes.ts v0.1.4 [--prerelease] [--to <ref>] [--from <tag>] [--repo owner/name] [--out file]
//
// The draft lists raw pull request titles for a maintainer to rewrite. It
// starts with a marker that blocks direct publication until someone edits it.
import { BRAND } from '../../shared/brand.ts';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { compareVersions } from '../../shared/desktop-version.ts';
import { channelOf, releaseTag, versionOf } from './manifest.ts';

const copy: Record<string, string> = JSON.parse(readFileSync(new URL('./release-copy.json', import.meta.url), 'utf8')).notes;

export const draftMarker = '<!-- release-notes-draft -->';

export type Change = { number: number; title: string };
type Published = { tag_name: string; prerelease: boolean; draft: boolean };
/** Calls the GitHub REST API for this repository and returns one JSON value per line. */
export type Api = (path: string, jq: string) => string;

function clean(title: string) {
  // Titles end up inside Markdown and HTML comments. Drop anything that could close them.
  return title.replace(/<!--|-->/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
}

// Escape inline Markdown so an unedited title can never form a bold lead that
// the Feishu card would extract as a highlight.
function literal(text: string) {
  return text.replace(/[\\`*_[\]~]/g, '\\$&');
}

/** Pull requests in commit order, from squash subjects "Title (#12)" or "Merge pull request #12" commits. */
export function mergedChanges(messages: string[]) {
  const changes = new Map<number, Change>();
  for (const message of messages) {
    const [subject, ...body] = message.split(/\r?\n/);
    const squash = /^(.+?)\s+\(#(\d+)\)$/.exec(subject.trim());
    const merge = /^Merge pull request #(\d+) from \S+$/.exec(subject.trim());
    const number = Number(squash?.[2] ?? merge?.[1]);
    const title = clean(squash ? squash[1] : body.find(line => line.trim()) ?? '');
    if (number && title && !changes.has(number)) changes.set(number, { number, title });
  }
  return [...changes.values()];
}

const conventional = /^(\w+)(?:\([^)]*\))?!?:\s*/;

export function kindOf(title: string) {
  const type = conventional.exec(title)?.[1].toLowerCase();
  if (type) {
    if (['fix', 'hotfix', 'revert'].includes(type)) return 'fix';
    if (['ci', 'chore', 'build', 'test', 'tests', 'docs', 'refactor', 'style'].includes(type)) return 'internal';
    return 'feature';
  }
  if (/^(?:Bump|Merge|Release)\b/i.test(title)) return 'internal';
  if (/^(?:Fix|Fixes|Fixed|Restore|Recover|Repair|Resolve|Prevent|Revert|Correct)\b/i.test(title)) return 'fix';
  return 'feature';
}

function headline(title: string) {
  const text = title.replace(conventional, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Compare only published tags in the same channel. Failed builds have no release.
 */
export function previousTag(tag: string, releases: Published[], prerelease = false) {
  const channel = channelOf({ tag_name: tag, prerelease });
  return releases
    .filter(r => !r.draft && releaseTag.test(r.tag_name) && compareVersions(r.tag_name, tag) < 0 &&
      channelOf(r) === channel)
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0]?.tag_name;
}

const lines = (text: string) => text.split('\n').filter(Boolean).map(line => JSON.parse(line));

export function collectChanges(tag: string, to: string, api: Api, from?: string, prerelease = false) {
  versionOf(tag);
  const base = from ?? previousTag(tag, lines(api('releases?per_page=100', '.[] | {tag_name, prerelease, draft}')), prerelease);
  if (!base) throw new Error(`No earlier release before ${tag}`);
  const messages: string[] = lines(api(`compare/${base}...${to}?per_page=100`, '.commits[].commit.message | tojson'));
  return { from: base, changes: mergedChanges(messages) };
}

export function publishedNotes(tag: string, sha: string, api: Api, notes?: string) {
  const { from, changes } = collectChanges(tag, sha, api);
  const list = changes.map(change => `- ${literal(change.title)} (#${change.number})`);
  return [notes?.trim(), `### Merged pull requests (\`${from}..${tag}\`)`, list.join('\n') || 'No merged pull requests.']
    .filter(Boolean).join('\n\n') + '\n';
}

export function draftNotes(tag: string, changes: Change[], range: { from: string; to: string }) {
  const list = (kind: string, title = headline) => changes.filter(c => kindOf(c.title) === kind)
    .map(c => `- ${literal(title(c.title))} (#${c.number})`);
  const section = (heading: string, items: string[]) => [heading, '', ...(items.length ? items : ['- '])];
  const internal = list('internal', title => title);
  return [
    draftMarker,
    `<!-- Generated from ${changes.length} pull requests merged between ${range.from} and ${range.to}. ` +
      'Rewrite each item for users with a short bold lead, remove pull request numbers, ' +
      'fill in the feishu-summary block, then delete this comment and the draft marker. -->',
    '',
    `# \`${tag}\` — `,
    '',
    ...section("## What's new", list('feature')),
    '',
    ...section('### Fixes', list('fix')),
    '',
    ...section('### macOS (Apple silicon and Intel)', [
      "Requires macOS 13.0 (Ventura) or later. On macOS 12, keep the version you have. It won't update to this release.",
    ]),
    '',
    '---',
    '',
    copy.chinese,
    '',
    copy.chineseIntro,
    '',
    '<!-- feishu-summary -->',
    '<!--',
    '-->',
    '<!-- /feishu-summary -->',
    '',
    ...section(copy.features, list('feature')),
    '',
    ...section(copy.fixes, list('fix')),
    '',
    ...section(copy.mac, [copy.macRequirement]),
    '',
    ...(internal.length ? ['<!-- Internal changes, usually left out of the notes:', ...internal, '-->'] : []),
    '',
  ].join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '\n');
}

/** Stable releases must not go out with an empty or unedited body. */
export function checkNotes(notes: string | undefined, { publish, prerelease }: { publish: boolean; prerelease: boolean }) {
  if (!publish) return;
  if (notes?.includes(draftMarker)) {
    throw new Error('Release notes still contain the draft marker. Edit the generated draft before publishing.');
  }
  if (!prerelease && !notes?.trim()) {
    throw new Error('Stable publication requires notes_path with the release notes. Create a draft release instead to review generated notes.');
  }
  // GitHub hides HTML comments, so a file with only the feishu-summary block shows no notes at all.
  if (!prerelease && !notes?.replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim()) {
    throw new Error('Stable release notes need visible text outside HTML comments.');
  }
}

/**
 * Notes for a new release: the checked-in file when given, otherwise a
 * generated draft for releases a maintainer reviews before publishing.
 */
export function releaseNotes(
  options: { notesPath?: string; publish: boolean; prerelease: boolean; tag: string; sha: string },
  io: { readBlob(path: string): string; api: Api; warn(message: string): void },
) {
  const notes = options.notesPath ? io.readBlob(options.notesPath) : undefined;
  checkNotes(notes, options);
  if (notes !== undefined || options.publish) return notes;
  try {
    const { from, changes } = collectChanges(options.tag, options.sha, io.api, undefined, options.prerelease);
    return draftNotes(options.tag, changes, { from, to: options.sha.slice(0, 12) });
  } catch (error) {
    // The draft stays reviewable without generated notes.
    io.warn(`Could not generate draft release notes: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function githubApi(repo: string): Api {
  return (path, jq) => execFileSync('gh', ['api', '--paginate', `repos/${repo}/${path}`, '--jq', jq], { encoding: 'utf8' });
}

if (import.meta.main) {
  const { positionals: [tag], values } = parseArgs({
    allowPositionals: true,
    options: { prerelease: { type: 'boolean', default: false }, from: { type: 'string' }, to: { type: 'string', default: 'main' }, repo: { type: 'string', default: BRAND.repositorySlug }, out: { type: 'string' } },
  });
  if (!tag) throw new Error('Usage: draft-notes.ts <tag> [--prerelease] [--to ref] [--from tag] [--repo owner/name] [--out file]');
  const { from, changes } = collectChanges(tag, values.to!, githubApi(values.repo!), values.from, values.prerelease);
  const draft = draftNotes(tag, changes, { from, to: values.to! });
  if (values.out) writeFileSync(values.out, draft);
  else process.stdout.write(draft);
}
