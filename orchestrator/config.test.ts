import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFrom, portfoliosFrom } from './config.ts';

const env = {
  LANDING_HOST: 'scoolio-demo.tiboit.org',
  SLOT_HOST_TEMPLATE: 'scoolio-demo-s{n}.tiboit.org',
  TURNSTILE_SITEKEY: 'k',
  TURNSTILE_SECRET: 's',
};

test('a live Stripe key is refused: a demo takes no money', () => {
  assert.throws(() => configFrom({ ...env, STRIPE_TEST_KEY: 'sk_live_abc' }), /sandbox key/);
  assert.equal(configFrom({ ...env, STRIPE_TEST_KEY: 'sk_test_abc' }).stripeTestKey, 'sk_test_abc');
});

test('a portfolio has to be an https address with a label', () => {
  assert.throws(() => portfoliosFrom('{"x": {"url": "javascript:alert(1)", "label": "X"}}'));
  assert.throws(() => portfoliosFrom('{"x": {"url": "http://example.com", "label": "X"}}'));
  assert.throws(() => portfoliosFrom('{"x": {"url": "https://example.com"}}'));
  assert.deepEqual(
    portfoliosFrom('{"tibo": {"url": "https://tibo.example/", "label": "Tibo"}}').get('tibo'),
    { url: 'https://tibo.example/', label: 'Tibo' },
  );
});

test('the hosts are required, and the slot host names its number', () => {
  assert.throws(
    () => configFrom({ ...env, SLOT_HOST_TEMPLATE: 'scoolio-demo.tiboit.org' }),
    /\{n\}/,
  );
});
