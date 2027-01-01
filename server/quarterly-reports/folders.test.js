const assert = require('node:assert/strict');
const { findOrCreateReportYearFolder } = require('./index');

const folders = [];
const vaultData = { folders };
const nowIso = () => '2027-01-01T00:00:00.000Z';

const quarter2026 = findOrCreateReportYearFolder(vaultData, 'Quarterly Report', 2026, 'financialReports', nowIso);
const annual2026 = findOrCreateReportYearFolder(vaultData, 'Annual Report', 2026, 'financialReports', nowIso);

assert.notEqual(quarter2026, annual2026);
assert.equal(folders.length, 4);
assert.deepEqual(
  folders.map(({ name, parentFolderId }) => ({ name, parentFolderId })),
  [
    { name: 'Quarterly Reports', parentFolderId: null },
    { name: '2026', parentFolderId: folders[0].folderId },
    { name: 'Annual Reports', parentFolderId: null },
    { name: '2026', parentFolderId: folders[2].folderId },
  ]
);
assert.equal(
  findOrCreateReportYearFolder(vaultData, 'Quarterly Report', 2026, 'financialReports', nowIso),
  quarter2026
);
const annual2027 = findOrCreateReportYearFolder(vaultData, 'Annual Report', 2027, 'financialReports', nowIso);
const annual2027Folder = folders.find((folder) => folder.folderId === annual2027);
assert.equal(annual2027Folder.name, '2027');
assert.equal(annual2027Folder.parentFolderId, folders[2].folderId);
assert.equal(
  findOrCreateReportYearFolder(vaultData, 'Other', 2026, 'financialReports', nowIso),
  null
);

console.log('Quarterly report folder tests passed.');
