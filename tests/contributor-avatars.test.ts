import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderContributors } from '../.github/scripts/contributor-avatars.ts';

const user = (id: number) => ({ type: 'User', id, login: 'user-' + id, contributions: 1 });
const avatar = async () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('avatar grid combines pages, filters non-users and orders unique accounts deterministically', async () => {
  const pages = [
    [user(3), { ...user(4), type: 'Bot' }, { ...user(5), type: 'Anonymous' }],
    [user(1), user(3), { ...user(2), contributions: 2 }],
  ];
  const svg = await renderContributors(pages, avatar);
  assert.equal(svg, await renderContributors(pages.reverse(), avatar));
  assert.deepEqual([...svg.matchAll(/<title>user-(\d+)<\/title>/g)].map(m => m[1]), ['2', '1', '3']);
  assert.equal(svg.match(/xlink:href="data:image\/png;base64,/g)?.length, 3);
  assert.doesNotMatch(svg, /href="https?:/);
});

test('avatar grid wraps and keeps its final row visible', async () => {
  const svg = await renderContributors([Array.from({ length: 14 }, (_, i) => user(i + 1))], avatar);
  assert.match(svg, /viewBox="0 0 824 120"/);
  assert.match(svg, /translate\(0 64\)"><title>user-14/);
});

test('empty, unsafe or failed inputs abort the entire refresh', async () => {
  await assert.rejects(renderContributors([[]], avatar), /empty/);
  await assert.rejects(renderContributors([[user(-1)]], avatar), /Invalid/);
  await assert.rejects(renderContributors([[{ ...user(1), login: '<script>' }]], avatar), /Invalid/);
  await assert.rejects(renderContributors([[user(1)]], async () => Buffer.from('<svg/>')), /raster/);
  await assert.rejects(renderContributors([[user(1), user(2)]], async id => {
    if (id === 2) throw new Error('Unavailable');
    return avatar();
  }), /Unavailable/);
});

test('all README languages link the same daily grid to the full contribution history', () => {
  for (const locale of ['', '.zh-CN', '.ja', '.ko', '.id', '.th', '.tr', '.es', '.de']) {
    const md = readFileSync(`README${locale}.md`, 'utf8');
    assert.match(md, /href="https:\/\/github\.com\/nexu-io\/opentv\/graphs\/contributors">\s*<img src="https:\/\/raw\.githubusercontent\.com\/nexu-io\/opentv\/readme-contributors\/contributors\.svg" alt="[^"]+"/);
    assert.doesNotMatch(md, /contrib\.rocks/);
  }
});
