'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const test = require('node:test');
const {
  cleanLines,
  describeExecutable,
  isCodexVersionText,
  readCodexVersion,
  resolveCodexExecutable,
} = require('../src/codex-app-server');

test('cleanLines trims wrappers returned by command discovery', () => {
  assert.deepEqual(cleanLines('  one  \r\n\r\n two\n'), ['one', 'two']);
});

test('executable identity checks fail closed', () => {
  assert.equal(isCodexVersionText('codex-cli 0.151.0'), true);
  assert.equal(isCodexVersionText('codex-cli 0.151.0-alpha.7.1'), true);
  assert.equal(isCodexVersionText('not-codex 0.151.0'), false);
  assert.throws(() => describeExecutable(process.execPath), /only start an executable named/u);
});

test('installed Codex resolves to a native executable and reports a version', () => {
  const executable = resolveCodexExecutable('');
  assert.equal(fs.existsSync(executable.command), true);
  if (process.platform === 'win32') {
    assert.equal(executable.command.toLowerCase().endsWith('.exe'), true);
  }
  assert.match(readCodexVersion(executable.command), /codex/i);
  if (process.platform === 'win32') {
    const wrapperVersion = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'codex.cmd --version'], {
      encoding: 'utf8',
      windowsHide: true,
    }).stdout.trim();
    assert.equal(readCodexVersion(executable.command), wrapperVersion);
  }
});
