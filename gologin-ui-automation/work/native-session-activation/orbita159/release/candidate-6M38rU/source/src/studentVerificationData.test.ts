import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStudentRecords, serializeStudentRecords, recordFingerprint } from './core/studentVerificationData.js';

const fixture = 'Example University\nExample\nStudent\n2\n29\n2004\nstudent@example.edu';
test('seven field values support BOM, CRLF, multiple records and stable roundtrip', () => {
  const records = parseStudentRecords('\uFEFF' + `${fixture}\n\n${fixture}\n`.replace(/\n/g, '\r\n'));
  assert.equal(records.length, 2);
  assert.deepEqual(parseStudentRecords(serializeStudentRecords(records)), records);
  assert.match(recordFingerprint(records[0]), /^[a-f0-9]{64}$/);
  assert.equal(recordFingerprint(records[0]), recordFingerprint(records[1]));
});
test('empty queue parses and malformed blocks/dates/emails are rejected', () => {
  assert.deepEqual(parseStudentRecords(''), []);
  for (const bad of [fixture.replace('2004', '2003'), fixture.replace('\n2\n', '\n13\n'), fixture + '\nextra', fixture.replace('Example\n', '\n'), fixture.replace('@example.edu', ''), `${fixture}\n\n\n${fixture}`]) {
    assert.throws(() => parseStudentRecords(bad));
  }
});
