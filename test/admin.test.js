const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGrowthReport, buildBroadcastScanFilter } = require('../src/bot/admin');

test('buildGrowthReport renders daily new users with bars for short ranges', () => {
  const rows = [
    { label: '02 Dec', newCount: 5, isToday: true },
    { label: '01 Dec', newCount: 9, isToday: false },
    { label: '30 Nov', newCount: 0, isToday: false },
  ];
  const txt = buildGrowthReport(3, rows);
  assert.ok(txt.includes('<b>Growth Report</b>'));
  assert.ok(txt.includes('Last 3 days · IST'));
  assert.ok(txt.includes('02 Dec*'));
  assert.ok(txt.includes('█'));
  assert.ok(txt.includes('·'));
  assert.ok(txt.includes('* Today'));
  assert.ok(txt.includes('<b>New users: 14</b>'));
  assert.ok(!txt.toLowerCase().includes('active'));
  assert.ok(!txt.includes('Total users'));
});

test('buildGrowthReport uses a plain table for long ranges', () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({
    label: `${String(15 - i).padStart(2, '0')} Nov`,
    newCount: i + 1,
    isToday: i === 0,
  }));
  const txt = buildGrowthReport(15, rows);
  assert.ok(!txt.includes('█'));
  assert.ok(!txt.includes('Trend'));
  assert.ok(txt.includes('<b>New users: 120</b>'));
});

test('buildGrowthReport shows an empty state when there are no new users', () => {
  const txt = buildGrowthReport(7, [
    { label: '02 Dec', newCount: 0, isToday: true },
  ]);
  assert.ok(txt.includes('Last 7 days · IST'));
  assert.ok(txt.includes('No new users in this period.'));
  assert.ok(!txt.includes('<pre>'));
});

test('broadcast scan checks users not yet verified during the current run', () => {
  const run = new Date('2026-01-01T00:00:00.000Z');
  const filter = buildBroadcastScanFilter(run);
  assert.deepEqual(filter.isBlocked, { $ne: true });
  assert.deepEqual(filter.$or, [
    { channelCheckedAt: null },
    { channelCheckedAt: { $lt: run } },
  ]);
});
