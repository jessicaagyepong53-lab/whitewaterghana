const assert = require('node:assert/strict');
const { runAutomaticReports } = require('./index');

async function main() {
  const archivedReports = [
    { category: 'Quarterly Report', periodLabel: 'Q4 2026', fileName: 'WWW-Quarterly-Report-2026-Q4.pdf' },
    { category: 'Annual Report', periodLabel: '2026', fileName: 'WWW-Annual-Report-2026.pdf' },
  ];
  const AppData = {
    findOne: ({ key }) => ({
      lean: async () => key === 'ww_record_vault'
        ? { data: { financialReports: archivedReports } }
        : null,
    }),
  };

  const results = await runAutomaticReports({ AppData }, new Date(2027, 0, 1, 0, 15));
  assert.deepEqual(results, []);

  console.log('Automatic report scheduling tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
