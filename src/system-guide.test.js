'use strict';

const assert = require('node:assert/strict');
const { getTour } = require('./system-guide');

const staffTour = getTour('staff');
const supervisorTour = getTour('supervisor');
const managerTour = getTour('manager');
const ceoTour = getTour('ceo');

assert.equal(staffTour.title, 'Staff & Supervisor walkthrough');
assert.equal(supervisorTour.title, 'Staff & Supervisor walkthrough');
assert.ok(staffTour.steps.some((step) => step.page === 'inventory'));
assert.ok(staffTour.steps.some((step) => step.page === 'invoices'));
assert.ok(staffTour.steps.some((step) => step.page === 'vendors'));
assert.equal(staffTour.steps.some((step) => step.page === 'accounting'), false);
assert.equal(staffTour.steps.some((step) => step.page === 'users'), false);
assert.equal(managerTour.title, 'Management walkthrough');
assert.ok(managerTour.steps.some((step) => step.page === 'accounting'));
assert.ok(managerTour.steps.some((step) => step.page === 'reports'));
assert.ok(managerTour.steps.some((step) => step.page === 'users'));
assert.ok(managerTour.steps.some((step) => step.steps.some((text) => /CEO-only/i.test(text))));
assert.ok(ceoTour.steps.some((step) => step.page === 'approvals'));

console.log('System guide role tests passed.');
