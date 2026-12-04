// The fetch build's requests, against a fake fetch that answers each with a redirect.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IQClient } from '../../../dist/publisher/fetch.js';
import { SECRET, STREAM } from './fake-transport.mjs';

test('a publish never follows a redirect: the server redirects only browsers, and a 3xx is a refusal, as in the Node build', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), redirect: init.redirect });
    // What fetch() returns for a redirect it does not follow; one it follows would send the body and the token to Location.
    return new Response(null, { status: 307, headers: { Location: 'https://elsewhere.test/' } });
  };
  const errors = [];
  const client = new IQClient({ url: 'http://iq.test', appKey: 'demo-app', appSecret: SECRET, minOpen: 0, fetch, errorHandler: (error) => errors.push(error) });

  await assert.rejects(client.reserve(STREAM), (error) => error.status === 307);
  const pub = client.publisher(STREAM);
  assert.deepEqual(await pub.close(), { status: 307, closed: false });
  assert.equal(errors[0].status, 307);
  assert.equal(await client.closeStream(STREAM).catch((error) => error.status), 307);
  assert.deepEqual(calls.map((call) => call.redirect), ['manual', 'manual', 'manual'], 'reserve, the stream request, closeStream: once each, never retried');
  assert.ok(calls.every((call) => call.url === `http://iq.test/${STREAM}`));
});
