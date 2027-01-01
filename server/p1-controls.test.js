'use strict';

const assert = require('assert');
const {
  validateApprovalDecision,
  normalizeClosedPeriods,
  activeClosedPeriods,
} = require('./p1-controls');

assert.throws(
  () => validateApprovalDecision({
    decision: 'approve',
    reason: '',
    approval: { status: 'Pending', submitted_by_user_id: 'maker' },
    actor: { id: 'approver' },
  }),
  /decision reason/i,
);

assert.throws(
  () => validateApprovalDecision({
    decision: 'approve',
    reason: 'Reviewed',
    approval: { status: 'Pending', submitted_by_user_id: 'same-user' },
    actor: { id: 'same-user' },
  }),
  /cannot approve their own request/i,
);

assert.doesNotThrow(() => validateApprovalDecision({
  decision: 'approve',
  reason: 'Reviewed supporting evidence',
  approval: { status: 'Pending', submitted_by_user_id: 'maker' },
  actor: { id: 'approver' },
}));

const periods = normalizeClosedPeriods([
  { month: '2027-01', closedAt: '2027-01-31T00:00:00Z' },
  { month: '2026-12', reopenedAt: '2027-01-01T00:00:00Z' },
]);
assert.strictEqual(periods.length, 2);
assert.deepStrictEqual(activeClosedPeriods(periods).map((row) => row.month), ['2027-01']);

console.log('P1 controls tests passed.');
