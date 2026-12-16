#!/usr/bin/env node
/**
 * GA measurement ID stays off unless it looks like a GA4 tag.
 */
import { parseGaMeasurementId } from '../src/config.js';

let failed = 0;
function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

assert('empty measurement id is off', parseGaMeasurementId('') === '');
assert('whitespace measurement id is off', parseGaMeasurementId('  ') === '');
assert('invalid measurement id is off', parseGaMeasurementId('UA-123') === '');
assert('lowercase measurement id is off', parseGaMeasurementId('g-abc123') === '');
assert('valid measurement id is kept', parseGaMeasurementId(' G-AB12CD34 ') === 'G-AB12CD34');

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log('analytics unit tests passed');
