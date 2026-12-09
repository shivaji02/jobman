const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyLocation, byLocationPreference } = require('../src/core/location');

test('Hyderabad ranks best, then Bangalore, Chennai', () => {
  const h = classifyLocation('Hyderabad, Telangana');
  const b = classifyLocation('Bengaluru');
  const c = classifyLocation('Chennai');
  assert.ok(h.allowed && b.allowed && c.allowed);
  assert.ok(h.rank < b.rank && b.rank < c.rank);
});

test('Mumbai region is rejected even alongside other cities', () => {
  for (const t of ['Mumbai', 'Navi Mumbai, Maharashtra', 'Thane', 'Bangalore / Mumbai', 'Hyderabad, Mumbai']) {
    assert.equal(classifyLocation(t).allowed, false, t);
  }
});

test('non-south cities are rejected; remote-India allowed; unknown is allowed', () => {
    assert.equal(classifyLocation('Gurgaon, Haryana').allowed, false);
  // 2026-11-28: remote open to India is allowed; abroad-only remote is not.
  assert.equal(classifyLocation('Remote').allowed, true);
  assert.equal(classifyLocation('Remote').city, null);
  assert.equal(classifyLocation('Remote - India').city, 'Remote (India)');
  assert.equal(classifyLocation('India (Remote)').allowed, true);
  assert.equal(classifyLocation('Remote - USA').allowed, false);
  assert.equal(classifyLocation('Remote, Europe').allowed, false);
  assert.equal(classifyLocation('Remote, Noida').allowed, false);
  assert.ok(classifyLocation('Remote - India').rank > classifyLocation('Visakhapatnam').rank);
  assert.equal(classifyLocation('Remote - Hyderabad').allowed, true);
  assert.equal(classifyLocation('').allowed, true);
});

test('byLocationPreference sorts Hyderabad first', () => {
  const sorted = [{ location: 'Chennai' }, { location: '' }, { location: 'Hyderabad' }, { location: 'Bangalore' }]
    .sort(byLocationPreference).map((j) => j.location);
  assert.deepEqual(sorted, ['Hyderabad', 'Bangalore', 'Chennai', '']);
});

test('Pune is allowed only for good companies and ranks after the south', () => {
  assert.equal(classifyLocation('Pune', 'Random Staffing Pvt Ltd').allowed, false);
  const g = classifyLocation('Pune, Maharashtra', 'Atlassian');
  assert.equal(g.allowed, true);
  assert.ok(g.rank > classifyLocation('Chennai').rank);
  assert.equal(classifyLocation('Pune, Mumbai', 'Google').allowed, false);
  assert.equal(classifyLocation('Pune, Hyderabad', 'Unknown Co').city, 'Hyderabad');
});

test('classifyPageLocation: a named place outside policy is rejected, unlike free text', () => {
  const { classifyPageLocation } = require('../src/core/location');
  assert.equal(classifyPageLocation('New York City • In office').allowed, false);
  assert.equal(classifyPageLocation('San Francisco').allowed, false);
  assert.equal(classifyPageLocation('Hyderabad • In office').city, 'Hyderabad');
  assert.equal(classifyPageLocation('Bengaluru • Remote only').allowed, true);
  assert.equal(classifyPageLocation('Remote • India').allowed, true);
  assert.equal(classifyPageLocation('India').allowed, true);
  assert.equal(classifyPageLocation('').allowed, true);
  assert.equal(classifyPageLocation('Mumbai').allowed, false);
});
