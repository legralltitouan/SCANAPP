import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseValidSessionTokenRecord,
  serializeSessionTokenRecord,
  WORKSPACE_TOKEN_TTL_MS,
} from './workspaceAuth';

test('serializeSessionTokenRecord & parseValidSessionTokenRecord scope tokens by uid and TTL', () => {
  const now = 1_700_000_000_000;
  const serialized = serializeSessionTokenRecord('uid-alice', 'ya29.secret-token', now);

  assert.equal(
    parseValidSessionTokenRecord(serialized, 'uid-alice', now + 60_000),
    'ya29.secret-token'
  );

  // Scoped strictly to matching account uid (prevents cross-account leakage)
  assert.equal(parseValidSessionTokenRecord(serialized, 'uid-bob', now + 60_000), null);

  // Rejects expired tokens automatically
  assert.equal(
    parseValidSessionTokenRecord(serialized, 'uid-alice', now + WORKSPACE_TOKEN_TTL_MS + 1),
    null
  );

  // Rejects malformed payloads cleanly
  assert.equal(parseValidSessionTokenRecord('{bad json', 'uid-alice', now), null);
  assert.equal(parseValidSessionTokenRecord(null, 'uid-alice', now), null);
});
