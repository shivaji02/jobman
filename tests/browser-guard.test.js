const test = require('node:test');
const assert = require('node:assert/strict');
const { isBrowserProtocolError } = require('../src/core/browser');

test('browser guard: a Puppeteer protocol timeout is survivable; other errors are not', () => {
  const timeout = Object.assign(new Error("Page.addScriptToEvaluateOnNewDocument timed out. Increase the 'protocolTimeout' setting"), { name: 'ProtocolError' });
  assert.equal(isBrowserProtocolError(timeout), true);
  assert.equal(isBrowserProtocolError(new Error('Protocol error (Target.attachToTarget): Target closed')), true);
  assert.equal(isBrowserProtocolError(new TypeError("Cannot read properties of undefined (reading 'title')")), false);
  assert.equal(isBrowserProtocolError(undefined), false);
});
