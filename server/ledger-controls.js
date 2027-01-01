'use strict';

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? roundMoney(number) : 0;
}

function stableText(value) {
  return JSON.stringify(value == null ? null : value);
}

function canonicalRow(row) {
  if (!row || typeof row !== 'object') return stableText(row);
  const stable = {
    date: String(row.date || ''),
    desc: String(row.desc || ''),
    account: String(row.account || ''),
    type: String(row.type || ''),
    debit: money(row.debit),
    credit: money(row.credit),
  };
  if (row.journalId) stable.journalId = String(row.journalId);
  if (row.lineId) stable.lineId = String(row.lineId);
  if (row.status) stable.status = String(row.status);
  if (row.reversalOf) stable.reversalOf = String(row.reversalOf);
  if (row.reversalReason) stable.reversalReason = String(row.reversalReason);
  if (row.reversalJournalId) stable.reversalJournalId = String(row.reversalJournalId);
  return stableText(stable);
}

function legacyLedgerKey(row) {
  if (!row || typeof row !== 'object') return '';
  return 'LEGACY:' + canonicalRow(row).replace(/[^a-zA-Z0-9]/g, '').slice(0, 80);
}

function validateLedgerPostings(priorLedger, incomingLedger) {
  const prior = Array.isArray(priorLedger) ? priorLedger : [];
  const incoming = Array.isArray(incomingLedger) ? incomingLedger : [];

  const priorJournalGroups = new Map();
  const priorLegacyKeys = new Set();
  for (const row of prior) {
    if (row && row.journalId) {
      const id = String(row.journalId);
      if (!priorJournalGroups.has(id)) priorJournalGroups.set(id, []);
      priorJournalGroups.get(id).push(row);
    } else {
      const key = legacyLedgerKey(row);
      if (key) priorLegacyKeys.add(key);
    }
  }

  const incomingJournalGroups = new Map();
  for (const row of incoming) {
    if (!row || typeof row !== 'object') continue;
    if (row.journalId) {
      const id = String(row.journalId);
      if (!incomingJournalGroups.has(id)) incomingJournalGroups.set(id, []);
      incomingJournalGroups.get(id).push(row);
    }
  }

  // Posted original journals and legacy rows cannot be altered or removed.
  for (const [id, priorRows] of priorJournalGroups) {
    const incomingRows = incomingJournalGroups.get(id);
    if (!incomingRows) {
      throw new Error(`Posted journal ${id} was removed. Posted entries must be reversed.`);
    }
    const priorCanonical = priorRows.map(canonicalRow).sort();
    const incomingCanonical = incomingRows.map(canonicalRow).sort();
    if (stableText(priorCanonical) !== stableText(incomingCanonical)) {
      throw new Error(`Posted journal ${id} was changed. Posted entries must be reversed.`);
    }
  }

  for (const priorRow of prior) {
    if (priorRow && priorRow.journalId) continue;
    const key = legacyLedgerKey(priorRow);
    if (!incoming.some((row) => !row.journalId && legacyLedgerKey(row) === key)) {
      throw new Error(`A posted legacy ledger entry was removed or changed. Posted entries must be reversed.`);
    }
  }

  for (const row of incoming) {
    if (!row || typeof row !== 'object') continue;
    if (!row.journalId) {
      if (prior.length === 0) continue;
      if (!priorLegacyKeys.has(legacyLedgerKey(row))) {
        throw new Error('New ledger entries must use a balanced journal ID. Legacy-free lines are not accepted.');
      }
    }
  }

  for (const [id, rows] of incomingJournalGroups) {
    if (rows.length < 2) {
      throw new Error(`Journal ${id} must contain at least two ledger lines.`);
    }
    let debit = 0;
    let credit = 0;
    for (const row of rows) {
      const rowDebit = money(row.debit);
      const rowCredit = money(row.credit);
      if ((rowDebit > 0 && rowCredit > 0) || (rowDebit === 0 && rowCredit === 0)) {
        throw new Error(`Journal ${id} has an invalid line: enter either a debit or a credit, not both and not neither.`);
      }
      if (!String(row.account || '').trim()) {
        throw new Error(`Journal ${id} has a ledger line without an account.`);
      }
      debit += rowDebit;
      credit += rowCredit;
    }
    debit = roundMoney(debit);
    credit = roundMoney(credit);
    if (debit !== credit) {
      throw new Error(`Journal ${id} is unbalanced: debits ${debit.toFixed(2)} must equal credits ${credit.toFixed(2)}.`);
    }
  }

  // Stamp and validate all newly-added journal groups; existing original
  // groups remain unchanged.
  for (const [id, rows] of incomingJournalGroups) {
    if (priorJournalGroups.has(id)) continue;
    for (const row of rows) {
      if (row.reversalOf || row.reversalReason || row.reversalJournalId) {
        if (!row.reversalOf || !row.reversalReason || !row.reversalJournalId) {
          throw new Error(`Reversal journal ${id} is missing a reversal reason or reversal reference.`);
        }
        const originalId = String(row.reversalOf);
        const isLegacyReversal = originalId.startsWith('LEGACY:');
        if (!isLegacyReversal && !priorJournalGroups.has(originalId)) {
          throw new Error(`Reversal references missing journal ${originalId}.`);
        }
        if (isLegacyReversal && !priorLegacyKeys.has(originalId)) {
          throw new Error('Reversal references a missing legacy ledger entry.');
        }
      }
    }
  }

  return incoming;
}

function stampLedgerActor(rows, reqUser) {
  if (!Array.isArray(rows)) return rows;
  const now = new Date().toISOString();
  const name = String(reqUser && (reqUser.name || reqUser.email) || 'unknown');
  const role = String(reqUser && reqUser.role || 'unknown');
  return rows.map((row) => ({
    ...row,
    postedByName: row.postedByName || name,
    postedByRole: row.postedByRole || role,
    postedAt: row.postedAt || now,
  }));
}

module.exports = {
  canonicalRow,
  legacyLedgerKey,
  validateLedgerPostings,
  stampLedgerActor,
};
