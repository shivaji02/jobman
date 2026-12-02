const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openFoundTabs, orderFound } = require('../src/parallel');

const rec = (key, title, location) => ({ key, portal: 'naukri', job: { title, company: 'Co', url: key, location }, verdict: { score: 50 }, fullText: '' });

test('find: React Native first, then by city preference', () => {
  const order = orderFound([
    rec('a', 'Full Stack Developer', 'Hyderabad'),
    rec('b', 'React Native Developer', 'Chennai'),
    rec('c', 'React Native Developer', 'Hyderabad'),
    rec('d', 'Frontend Developer', 'Bangalore'),
  ]).map((r) => r.key);
  assert.deepEqual(order, ['c', 'b', 'a', 'd']);
});

test('find: opens up to the limit, and never reopens a job from an earlier run', async () => {
  const stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'find-')), 'state');
  const visited = [];
  const newPage = async () => ({ goto: async (u) => { visited.push(u); } });
  const found = [rec('https://x/1', 'React Native Developer', 'Hyderabad'), rec('https://x/2', 'Frontend Developer', 'Hyderabad'), rec('https://x/3', 'Full Stack Developer', 'Chennai')];
  const first = await openFoundTabs(found, { newPage, stateDir, maxTabs: 2, gapMs: 0 });
  assert.equal(first.length, 2);
  assert.equal(first[0].url, 'https://x/1');
  const second = await openFoundTabs(found, { newPage, stateDir, maxTabs: 5, gapMs: 0 });
  assert.deepEqual(second.map((t) => t.url), ['https://x/3']);
  assert.equal(visited.length, 3);
});
