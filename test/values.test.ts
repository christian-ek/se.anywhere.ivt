import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alarmTokens, isAlarm } from '../lib/alarm';
import { loginErrorKey, missingCredential, normalizeCredentials } from '../lib/credentials';
import { isReplyFor } from '../lib/gateway-client';
import { isSensorFault, parseValue } from '../lib/values';

describe('parseValue', () => {
  it('turns numeric strings into numbers', () => {
    assert.equal(parseValue('21.5'), 21.5);
    assert.equal(parseValue('0'), 0);
  });

  it('leaves other values alone', () => {
    assert.equal(parseValue('low'), 'low');
    assert.equal(parseValue(''), '');
    assert.equal(parseValue(4.4), 4.4);
  });

  it('maps sensor faults to null', () => {
    assert.equal(parseValue(-3276.8), null);
    assert.equal(parseValue('3276.7'), null);
    assert.equal(isSensorFault(-3276.8), true);
    assert.equal(isSensorFault(-3.2), false);
  });
});

describe('isAlarm', () => {
  it('is false for ok, in any case', () => {
    assert.equal(isAlarm('ok'), false);
    assert.equal(isAlarm('OK'), false);
  });

  it('is true for any other status', () => {
    assert.equal(isAlarm('error'), true);
    assert.equal(isAlarm('maintenance'), true);
  });

  it('is unknown when the reply has no value', () => {
    assert.equal(isAlarm(undefined), null);
    assert.equal(isAlarm(''), null);
    assert.equal(isAlarm(42), null);
  });
});

describe('alarmTokens', () => {
  it('lists codes with their titles', () => {
    const tokens = alarmTokens([{ ccd: 1010 }, { ccd: '99999' }]);
    assert.equal(tokens.code, '1010, 99999');
    assert.match(tokens.description, /^1010: No communication via EMS BUS connection, 99999: Unknown error$/);
  });

  it('handles a missing or malformed list', () => {
    assert.deepEqual(alarmTokens(undefined), { code: '', description: '' });
    assert.deepEqual(alarmTokens([{}]), { code: '', description: '' });
  });
});

describe('credentials', () => {
  it('strips whitespace from serial and key and keeps the password as entered', () => {
    assert.deepEqual(normalizeCredentials({ serial: ' 0803 60364 ', key: 'abcd-efgh ', password: ' pass word ' }), {
      serial: '080360364', key: 'abcd-efgh', password: ' pass word ',
    });
  });

  it('reports the first missing field, treating the settings placeholder as missing', () => {
    assert.equal(missingCredential({ serial: '1', key: '-', password: 'x' }), 'key');
    assert.equal(missingCredential({ serial: '1', key: '2', password: 'x' }), null);
  });

  it('classifies login failures', () => {
    assert.equal(loginErrorKey(new SyntaxError('Unexpected token')), 'wrong_password');
    assert.equal(loginErrorKey(new Error('XMPP authentication failure')), 'wrong_serial_or_key');
    assert.equal(loginErrorKey(new Error('Connection timed out')), 'no_answer');
    assert.equal(loginErrorKey(new Error('REQUEST_TIMEOUT')), 'no_answer');
    assert.equal(loginErrorKey('boom'), 'unknown');
  });
});

describe('isReplyFor', () => {
  const uri = '/recordings/heatSources/total/energyMonitoring/consumedEnergy?interval=2026-12-06';

  it('accepts replies without an id (errors, PUT acks)', () => {
    assert.equal(isReplyFor(undefined, '/system/healthStatus'), true);
    assert.equal(isReplyFor({}, '/system/healthStatus'), true);
  });

  it('matches on the path', () => {
    assert.equal(isReplyFor({ id: '/system/healthStatus' }, '/system/healthStatus'), true);
    assert.equal(isReplyFor({ id: '/dhwCircuits/dhw1/actualTemp' }, '/system/healthStatus'), false);
  });

  it('matches recordings on their interval, with or without the query in the id', () => {
    assert.equal(isReplyFor({ id: uri, interval: '2026-12-06' }, uri), true);
    assert.equal(isReplyFor({ id: uri.split('?')[0], interval: '2026-12-06' }, uri), true);
    assert.equal(isReplyFor({ id: uri.split('?')[0], interval: '2026-12-05' }, uri), false);
  });
});
