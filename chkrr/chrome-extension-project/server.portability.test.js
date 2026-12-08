'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const {
  BUNDLE_ROOT,
  resolveBundleOverride,
  resolvePythonExecutable,
} = require('./server.js');

test('relative data overrides resolve from the bundle root', () => {
  assert.equal(
    resolveBundleOverride('shared data/results.txt', 'unused'),
    path.resolve(BUNDLE_ROOT, 'shared data/results.txt'),
  );
});

test('Python command names remain PATH lookups', () => {
  assert.equal(resolvePythonExecutable('python'), 'python');
  assert.equal(resolvePythonExecutable('py'), 'py');
});

test('relative Python executable paths resolve from the bundle root', () => {
  assert.equal(
    resolvePythonExecutable('runtime/python/python.exe'),
    path.resolve(BUNDLE_ROOT, 'runtime/python/python.exe'),
  );
});
