'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  boundedText,
  compactTitle,
  countDiff,
  exactNetworkTarget,
  extractUserText,
  flattenThread,
  isCompleteFileReview,
  normalizeLegacyFileChanges,
  normalizeFileChanges,
  statusLabel,
  toThreadSummary,
  toViewItem,
} = require('../src/thread-view-model');

test('thread summaries stay compact and preserve CLI metadata', () => {
  const summary = toThreadSummary({
    id: 'thread-1',
    preview: 'First line\nSecond line',
    cwd: 'C:\\work\\example',
    createdAt: 10,
    updatedAt: 20,
    recencyAt: 30,
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    source: 'cli',
  });

  assert.deepEqual(summary, {
    id: 'thread-1',
    title: 'First line',
    preview: 'First line\nSecond line',
    cwd: 'C:\\work\\example',
    workspace: 'example',
    createdAt: 10,
    updatedAt: 20,
    recencyAt: 30,
    status: 'Needs permission',
    source: 'cli',
  });
});

test('message content renders text and attachment labels without HTML interpretation', () => {
  assert.equal(
    extractUserText([
      { type: 'text', text: '<script>alert(1)</script>' },
      { type: 'localImage', path: 'C:\\image.png' },
      { type: 'skill', name: 'review' },
    ]),
    '<script>alert(1)</script>\n[Image: C:\\image.png]\n[Skill: review]',
  );
});

test('view items expose useful activity without raw reasoning content', () => {
  const reasoning = toViewItem({
    id: 'reasoning-1',
    type: 'reasoning',
    summary: ['Checking the project', 'Running tests'],
    content: ['private chain of thought'],
  });
  assert.equal(reasoning.text, 'Checking the project\n\nRunning tests');
  assert.equal(Object.hasOwn(reasoning, 'content'), false);

  const command = toViewItem({
    id: 'command-1',
    type: 'commandExecution',
    command: 'npm test',
    cwd: 'C:\\work',
    status: 'completed',
    aggregatedOutput: 'ok',
    exitCode: 0,
  });
  assert.equal(command.kind, 'command');
  assert.equal(command.output, 'ok');
  assert.equal(command.exitCode, 0);
});

test('file change counts ignore diff headers', () => {
  assert.deepEqual(countDiff('--- a/file\n+++ b/file\n-old\n+new\n context'), {
    additions: 1,
    deletions: 1,
  });
});

test('file change reviews preserve move destinations and completeness', () => {
  const [change] = normalizeFileChanges([
    {
      path: 'old.txt',
      kind: { type: 'move', move_path: 'new.txt' },
      diff: '',
    },
  ]);

  assert.equal(change.kind, 'move');
  assert.equal(change.movePath, 'new.txt');
  assert.equal(change.reviewComplete, true);
});

test('network approval targets require an exact protocol, host, and valid optional port', () => {
  assert.equal(exactNetworkTarget(), '');
  assert.equal(exactNetworkTarget({ protocol: 'https' }), '');
  assert.equal(exactNetworkTarget({ host: 'api.example.com' }), '');
  assert.equal(exactNetworkTarget({ protocol: 'https', host: 'api.example.com', port: 443 }), 'https://api.example.com:443');
  assert.equal(exactNetworkTarget({ protocol: 'https', host: 'api.example.com', port: 70_000 }), '');
  assert.equal(exactNetworkTarget({ protocol: 'https', host: 'api.example.com/path' }), '');
});

test('oversized file changes are visibly incomplete and cannot be treated as exact', () => {
  const [change] = normalizeFileChanges([{ path: 'large.txt', kind: 'update', diff: `+${'x'.repeat(200_100)}` }]);
  assert.equal(change.reviewComplete, false);
  assert.match(change.diff, /preview shortened/u);
});

test('file approval eligibility fails closed for missing or incomplete reviews', () => {
  assert.equal(isCompleteFileReview([]), false);
  assert.equal(isCompleteFileReview([{ reviewComplete: false }]), false);
  assert.equal(isCompleteFileReview([{ reviewComplete: true }, { reviewComplete: false }]), false);
  assert.equal(isCompleteFileReview([{ reviewComplete: true }]), true);
});

test('empty or missing legacy patch details cannot become an exact approval', () => {
  const missingUpdate = normalizeLegacyFileChanges({ 'file.txt': { kind: 'update' } });
  const emptyUpdate = normalizeLegacyFileChanges({ 'file.txt': { kind: 'update', unified_diff: '' } });
  const missingDelete = normalizeLegacyFileChanges({ 'file.txt': { kind: 'delete' } });
  const exactUpdate = normalizeLegacyFileChanges({ 'file.txt': { kind: 'update', unified_diff: '-old\n+new' } });
  const exactMove = normalizeLegacyFileChanges({
    'old.txt': { kind: 'move', move_path: 'new.txt' },
  });

  assert.equal(isCompleteFileReview(missingUpdate), false);
  assert.equal(isCompleteFileReview(emptyUpdate), false);
  assert.equal(isCompleteFileReview(missingDelete), false);
  assert.equal(isCompleteFileReview(exactUpdate), true);
  assert.equal(isCompleteFileReview(exactMove), true);
});

test('flattenThread keeps item order and removes empty reasoning summaries', () => {
  const messages = flattenThread({
    turns: [
      {
        id: 'turn-1',
        status: 'completed',
        items: [
          { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] },
          { id: 'reasoning-1', type: 'reasoning', summary: [] },
          { id: 'agent-1', type: 'agentMessage', text: 'Hi' },
        ],
      },
    ],
  });

  assert.deepEqual(
    messages.map((item) => [item.kind, item.text]),
    [
      ['user', 'Hello'],
      ['assistant', 'Hi'],
    ],
  );
});

test('small text helpers handle empty and oversized values', () => {
  assert.equal(compactTitle('\n  A title  \nmore'), 'A title');
  assert.equal(statusLabel({ type: 'systemError' }), 'Needs attention');
  assert.match(boundedText('abcdef', 3), /^abc/);
});
