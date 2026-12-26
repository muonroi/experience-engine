const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  applyDeterministicAssessment,
  resolveUnclearFallback,
} = require('../../.experience/judge-worker.js');

describe('judge-worker deterministic fallback', () => {
  it('does not mark UNCLEAR + error as IGNORED when deterministic assessment is irrelevant', () => {
    const verdict = resolveUnclearFallback('UNCLEAR', 'error', {
      touched: false,
      reason: 'wrong_task',
    });

    assert.strictEqual(verdict, 'IRRELEVANT');
  });

  it('keeps UNCLEAR neutral when a related command fails', () => {
    const verdict = resolveUnclearFallback('UNCLEAR', 'error', {
      touched: true,
      reason: 'project_match',
    });

    assert.strictEqual(verdict, 'UNCLEAR');
  });

  it('keeps UNCLEAR neutral on success and language overlap', () => {
    const verdict = applyDeterministicAssessment('UNCLEAR', 'success', {
      touched: true,
      reason: 'language_match',
    });

    assert.strictEqual(verdict, 'UNCLEAR');
    for (const reason of ['path_match', 'domain_command_match', 'project_match']) {
      assert.equal(resolveUnclearFallback('UNCLEAR', 'success', {touched: true, reason}), 'UNCLEAR');
      assert.equal(resolveUnclearFallback('FOLLOWED', 'success', {touched: true, reason}), 'FOLLOWED');
    }
  });

  it('leaves UNCLEAR neutral when deterministic assessment is unavailable', () => {
    assert.strictEqual(resolveUnclearFallback('UNCLEAR', 'error', null), 'UNCLEAR');
  });
});
