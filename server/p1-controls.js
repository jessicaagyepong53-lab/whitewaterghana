'use strict';

function validateApprovalDecision({ decision, reason, approval, actor }) {
  if (!['approve', 'reject', 'clarify'].includes(decision)) {
    throw new Error('Decision must be approve, reject, or clarify');
  }
  if (!String(reason || '').trim()) {
    throw new Error('A decision reason is required');
  }
  if (!approval) throw new Error('Approval request not found');
  if (approval.status !== 'Pending') throw new Error('Approval request has already been decided');
  const makerId = approval.submitted_by_user_id ? String(approval.submitted_by_user_id) : '';
  const actorId = actor && actor.id ? String(actor.id) : '';
  if (makerId && actorId && makerId === actorId) {
    throw new Error('The request maker cannot approve their own request');
  }
  return String(reason).trim();
}

function normalizeClosedPeriods(value) {
  const source = Array.isArray(value)
    ? value
    : (value && typeof value === 'object' && Array.isArray(value.periods) ? value.periods : []);
  return source
    .map((row) => typeof row === 'string' ? { month: row } : row)
    .filter((row) => row && /^\d{4}-\d{2}$/.test(String(row.month || '')))
    .map((row) => ({
      month: String(row.month),
      reason: String(row.reason || '').trim(),
      closedAt: row.closedAt || null,
      closedByName: row.closedByName || null,
      closedByRole: row.closedByRole || null,
      reopenedAt: row.reopenedAt || null,
      reopenedByName: row.reopenedByName || null,
      reopenedReason: row.reopenedReason || null,
    }));
}

function activeClosedPeriods(value) {
  return normalizeClosedPeriods(value).filter((row) => !row.reopenedAt);
}

module.exports = {
  validateApprovalDecision,
  normalizeClosedPeriods,
  activeClosedPeriods,
};
