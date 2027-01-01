'use strict';

const assert = require('assert');
const {
  validateLedgerPostings,
  legacyLedgerKey,
} = require('./ledger-controls');

function balancedJournal(id = 'JRN-1') {
  return [
    {
      date: '2027-01-01',
      desc: 'Cash sale',
      account: 'Cash',
      type: 'asset',
      debit: 100,
      credit: 0,
      journalId: id,
      lineId: `${id}-1`,
      status: 'posted',
    },
    {
      date: '2027-01-01',
      desc: 'Cash sale — counter entry',
      account: 'Sales',
      type: 'revenue',
      debit: 0,
      credit: 100,
      journalId: id,
      lineId: `${id}-2`,
      status: 'posted',
    },
  ];
}

function reversalFor(id) {
  return balancedJournal(id).map((row, index) => ({
    ...row,
    debit: row.credit,
    credit: row.debit,
    journalId: `REV-${id}`,
    lineId: `REV-${id}-${index + 1}`,
    status: 'reversed',
    reversalOf: id,
    reversalReason: 'Duplicate entry',
    reversalJournalId: `REV-${id}`,
  }));
}

assert.doesNotThrow(() => validateLedgerPostings([], balancedJournal()));

assert.throws(
  () => validateLedgerPostings([], [
    balancedJournal()[0],
    { ...balancedJournal()[1], credit: 90 },
  ]),
  /unbalanced/i,
);

const original = balancedJournal();
assert.throws(
  () => validateLedgerPostings(original, [
    { ...original[0], debit: 101 },
    original[1],
  ]),
  /changed|removed/i,
);

assert.doesNotThrow(() => validateLedgerPostings(original, [
  ...original,
  ...reversalFor('JRN-1'),
]));

const legacy = [{
  date: '2026-03-18',
  desc: 'Opening expense',
  account: 'Transport',
  type: 'expense',
  debit: 500,
  credit: 0,
}];
assert.doesNotThrow(() => validateLedgerPostings([], legacy));
assert.doesNotThrow(() => validateLedgerPostings(legacy, legacy));

const legacyKey = legacyLedgerKey(legacy[0]);
assert.ok(legacyKey.startsWith('LEGACY:'));
assert.doesNotThrow(() => validateLedgerPostings(legacy, [
  ...legacy,
]));

console.log('Ledger controls tests passed.');
