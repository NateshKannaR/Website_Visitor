import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifyDevice } from '../backend/device-intelligence.js';

const chrome = '(KHTML, like Gecko) Chrome/156.0.0.0';
const reducedAndroid = `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 ${chrome} Mobile Safari/537.36`;

test('Android models require a reported identifier and preserve the mobile browser version', () => {
  const fallback = identifyDevice(reducedAndroid);
  assert.equal(fallback.device, 'Mobile');
  assert.equal(fallback.intelligence.model, 'Unknown');
  assert.equal(fallback.intelligence.osVersion, 'Unknown');
  const withHints = identifyDevice(reducedAndroid, {
    platform: 'Android', platformVersion: '14.0.0', model: 'SM-S928B', mobile: true,
    brands: [{ brand: 'Google Chrome', version: '156.0.8078.79' }],
  });
  assert.equal(withHints.intelligence.manufacturer, 'Samsung');
  assert.equal(withHints.intelligence.model, 'SM-S928B');
  assert.equal(withHints.intelligence.commercialName, 'Galaxy S24 Ultra');
  assert.equal(withHints.intelligence.osVersion, '14.0.0');
  assert.equal(withHints.intelligence.browserVersion, '156.0.8078.79');
  const legacy = identifyDevice(reducedAndroid.replace('Android 10; K', 'Android 13; SM-S911B Build/TP1A.220624.014'));
  assert.equal(legacy.intelligence.model, 'SM-S911B');
  assert.equal(legacy.intelligence.commercialName, 'Galaxy S23');
});

test('Apple family tokens stay generic and Windows versions respect UA reduction', () => {
  const ipad = identifyDevice('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
  assert.equal(ipad.device, 'Tablet');
  assert.equal(ipad.os, 'iOS');
  assert.equal(ipad.intelligence.manufacturer, 'Apple');
  assert.equal(ipad.intelligence.model, 'Unknown');
  const windows = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ${chrome} Safari/537.36`;
  assert.equal(identifyDevice(windows).intelligence.osVersion, 'Unknown');
  assert.equal(identifyDevice(windows, { platform: 'Windows', platformVersion: '15.0.0' }).intelligence.osVersion, '11');
});
