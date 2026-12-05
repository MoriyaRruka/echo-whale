import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadFacts } from './facts-core.mjs';

const inputs = {
  v2Path: fileURLToPath(new URL('./examples/facts.md', import.meta.url)),
  today: '2026-01-03',
  temporalPolicy: 'block',
};

const result = loadFacts({
  ...inputs,
  revokePath: fileURLToPath(new URL('./examples/revocations.md', import.meta.url)),
});

assert.equal(result.mode, 'v2');
assert.deepEqual(result.ids, ['F-02']);
assert.equal(result.revokedApplied, 1);
assert.equal(result.temporal.counts.abnormal, 0);
console.log(result.text);

const mismatch = loadFacts({
  ...inputs,
  revokePath: fileURLToPath(new URL('./examples/revocations-mismatched.md', import.meta.url)),
});

const finding = mismatch.temporal.findings.find(({ code }) => code === 'revoke-mismatch');
assert.ok(finding);
assert.equal(mismatch.revokedApplied, 0);
assert.equal(mismatch.mode, 'temporal-blocked');
assert.deepEqual(mismatch.ids, []);
assert.equal(mismatch.text, '');
console.log(`\n撤销错位示例：${finding.detail}（${finding.ids.join('、')}）。本次暂停输出上下文。`);
