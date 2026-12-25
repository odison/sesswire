// Keep the shipped layouts independent of the current Store and its migrations.
export const legacyNow = Date.parse('2026-12-17T12:00:00.000Z')

const productV1 = "product IN ('codex','claude')"
const productV2 = `typeof(product) = 'text' AND length(product) BETWEEN 1 AND 64
  AND instr(product,char(0)) = 0 AND product NOT GLOB '*[^a-z0-9-]*' AND substr(product,1,1) GLOB '[a-z]'`

const schema = version => `
  CREATE TABLE schema_meta (version INTEGER NOT NULL);
  INSERT INTO schema_meta(version) VALUES (${version});
  CREATE TABLE sessions (
    address TEXT PRIMARY KEY,
    product TEXT NOT NULL CHECK (${version === 1 ? productV1 : productV2}),
    namespace TEXT NOT NULL,
    native_id TEXT NOT NULL,
    shortcode TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT,
    project_path TEXT,
    joined INTEGER NOT NULL DEFAULT 0 CHECK (joined IN (0,1)),
    runtime_id TEXT,
    binding_id TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    online INTEGER NOT NULL DEFAULT 0 CHECK (online IN (0,1)),
    seen_at TEXT NOT NULL,
    UNIQUE(product, namespace, native_id)
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    sender_address TEXT NOT NULL REFERENCES sessions(address),
    original_target TEXT NOT NULL,
    body TEXT NOT NULL,
    reply_to TEXT REFERENCES messages(id),
    fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE deliveries (
    message_id TEXT NOT NULL REFERENCES messages(id),
    recipient_address TEXT NOT NULL REFERENCES sessions(address),
    state TEXT NOT NULL CHECK (state IN ('pending','accepted','failed','unknown')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_attempt_id TEXT,
    detail TEXT,
    PRIMARY KEY(message_id, recipient_address)
  );
  CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unknown','accepted','failed')),
    evidence TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY(message_id, recipient_address) REFERENCES deliveries(message_id, recipient_address)
  );
  CREATE INDEX deliveries_pending_idx ON deliveries(state, recipient_address);
  CREATE INDEX messages_sender_idx ON messages(sender_address, created_at);
`

const handoffsV3 = `
  CREATE TABLE handoffs (
    recipient_address TEXT NOT NULL REFERENCES sessions(address),
    runtime_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
    phase TEXT NOT NULL CHECK (phase IN ('prepared','started','cancelled')),
    PRIMARY KEY(recipient_address,runtime_id,request_id)
  );
`

export function seedLegacyStore(db, version) {
  if (![1, 2, 3].includes(version)) throw new RangeError('Unsupported fixture version')
  db.exec(schema(version))
  if (version === 3) db.exec(handoffsV3)
  const timestamp = new Date(legacyNow).toISOString()
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
  insertSession.run('sender', 'codex', 'same-space', 'same-native', '@AAAAA', 'Sender', 'C:/sender', 1, 'runtime-sender', 'binding-sender', 7, 1, timestamp)
  insertSession.run('recipient', 'claude', 'same-space', 'same-native', '@BBBBB', 'Recipient', 'C:/recipient', 1, 'runtime-recipient', 'binding-recipient', 9, 1, timestamp)
  insertSession.run('left', version === 1 ? 'claude' : 'codebuddy', 'other-space', 'left-native', '@CCCCC', null, null, 0, null, null, 4, 0, timestamp)
  const insertMessage = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)')
  const insertDelivery = db.prepare('INSERT INTO deliveries VALUES (?,?,?,?,?,?)')
  for (const [id, sender, recipient, target, state, replyTo, count, attemptId] of [
    ['unknown-message', 'sender', 'recipient', '@BBBBB', 'unknown', null, 1, 'unknown-attempt'],
    version === 1
      ? ['pending-message', 'sender', 'left', '@CCCCC', 'pending', null, 0, null]
      : ['pending-message', 'sender', 'recipient', '@BBBBB', 'pending', null, 0, null],
    ['reply-message', 'recipient', 'sender', '@AAAAA', 'accepted', 'unknown-message', 1, 'accepted-attempt'],
    ['failed-message', 'sender', 'left', '@CCCCC', 'failed', null, 2, 'failed-attempt-2']
  ]) {
    const body = `body for ${id}`
    insertMessage.run(id, sender, target, body, replyTo, JSON.stringify([sender, target, body, replyTo, recipient]), timestamp)
    insertDelivery.run(id, recipient, state, count, attemptId, attemptId ? `detail for ${id}` : null)
  }
  const insertAttempt = db.prepare('INSERT INTO attempts VALUES (?,?,?,?,?,?,?,?,?)')
  insertAttempt.run('unknown-attempt', 'unknown-message', 'recipient', 'binding-recipient', 9, 'unknown', 'dispatch-started', timestamp, null)
  insertAttempt.run('accepted-attempt', 'reply-message', 'sender', 'binding-sender', 7, 'accepted', 'native-accepted', timestamp, timestamp)
  insertAttempt.run('failed-attempt-1', 'failed-message', 'left', 'old-binding', 2, 'failed', 'dispatch-not-started', timestamp, timestamp)
  insertAttempt.run('failed-attempt-2', 'failed-message', 'left', 'previous-binding', 3, 'failed', 'native-rejected', timestamp, timestamp)
  if (version === 3) {
    db.exec(`
      UPDATE attempts SET evidence='handoff-prepared' WHERE id='unknown-attempt';
      UPDATE deliveries SET detail='handoff-prepared' WHERE message_id='unknown-message';
      INSERT INTO handoffs VALUES ('recipient','runtime-recipient','legacy-claim','unknown-attempt','prepared');
    `)
  }
}
