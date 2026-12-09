import assert from 'node:assert/strict';
import test from 'node:test';
import { sendMagicLink } from '../src/email.js';

test('sendMagicLink sends escaped text and HTML through the EMAIL binding', async () => {
  const sent = [];
  const env = {
    SEND_FROM: 'login@example.test',
    EMAIL: {
      async send(message) {
        sent.push(message);
        return { messageId: 'msg_1' };
      },
    },
  };
  await sendMagicLink(env, { to: 'player@example.test', link: 'https://example.test/?a=1&b="quoted"' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'player@example.test');
  assert.equal(sent[0].from, 'login@example.test');
  assert.match(sent[0].subject, /sign-in link/);
  assert.match(sent[0].text, /\?a=1&b="quoted"/);
  assert.match(sent[0].html, /&amp;b=&quot;quoted&quot;/);
});
