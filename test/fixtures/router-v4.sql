-- Frozen v4 database, exported from the pre-migration Store using synthetic sessions.
-- Codex sent PING to review/lead v1 (Claude). After native acceptance, Claude
-- replied with the same request ID, then left. A subsequent send was refused
-- before review/lead was reassigned to Qoder at v2. No v5 schema is used here.

CREATE TABLE schema_meta (version INTEGER NOT NULL);
CREATE TABLE sessions (address TEXT PRIMARY KEY, product TEXT NOT NULL CHECK (typeof(product) = 'text' AND
  length(product) BETWEEN 1 AND 64 AND instr(product,char(0)) = 0 AND product NOT GLOB '*[^a-z0-9-]*' AND
  substr(product,1,1) GLOB '[a-z]'), namespace TEXT NOT NULL, native_id TEXT NOT NULL, shortcode TEXT NOT NULL
  COLLATE NOCASE UNIQUE, display_name TEXT, project_path TEXT, joined INTEGER NOT NULL DEFAULT 0 CHECK (joined IN
  (0,1)), runtime_id TEXT, binding_id TEXT, generation INTEGER NOT NULL DEFAULT 0, online INTEGER NOT NULL DEFAULT
  0 CHECK (online IN (0,1)), seen_at TEXT NOT NULL, UNIQUE(product, namespace, native_id));
CREATE TABLE messages (id TEXT PRIMARY KEY, sender_address TEXT NOT NULL REFERENCES sessions(address),
  original_target TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT REFERENCES messages(id), fingerprint TEXT NOT
  NULL, created_at TEXT NOT NULL, resolution_scope TEXT, resolution_version INTEGER, resolution_mode TEXT);
CREATE TABLE deliveries (message_id TEXT NOT NULL REFERENCES messages(id), recipient_address TEXT NOT NULL
  REFERENCES sessions(address), state TEXT NOT NULL CHECK (state IN ('pending','accepted','failed','unknown')),
  attempt_count INTEGER NOT NULL DEFAULT 0, last_attempt_id TEXT, detail TEXT, participant INTEGER NOT NULL DEFAULT
  1 CHECK(participant IN (0,1)), PRIMARY KEY(message_id, recipient_address));
CREATE TABLE attempts (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, recipient_address TEXT NOT NULL, binding_id
  TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('unknown','accepted','failed')),
  evidence TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, FOREIGN KEY(message_id, recipient_address)
  REFERENCES deliveries(message_id, recipient_address));
CREATE INDEX deliveries_pending_idx ON deliveries(state, recipient_address);
CREATE INDEX messages_sender_idx ON messages(sender_address, created_at);
CREATE TABLE handoffs (recipient_address TEXT NOT NULL REFERENCES sessions(address), runtime_id TEXT NOT NULL,
  request_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id), phase TEXT NOT NULL CHECK
  (phase IN ('prepared','started','cancelled')), PRIMARY KEY(recipient_address,runtime_id,request_id));
CREATE TABLE route_scopes (scope TEXT PRIMARY KEY, version INTEGER NOT NULL, owner TEXT NOT NULL, updated_at TEXT
  NOT NULL);
CREATE TABLE route_members (scope TEXT NOT NULL REFERENCES route_scopes(scope), address TEXT NOT NULL REFERENCES
  sessions(address), is_default INTEGER NOT NULL CHECK(is_default IN (0,1)), PRIMARY KEY(scope,address));
CREATE UNIQUE INDEX route_default_idx ON route_members(address) WHERE is_default=1;
CREATE TABLE route_names (scope TEXT NOT NULL REFERENCES route_scopes(scope), name TEXT NOT NULL, version INTEGER
  NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('unicast','group')), deleted INTEGER NOT NULL CHECK(deleted IN
  (0,1)), updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(scope,name));
CREATE TABLE route_targets (scope TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL REFERENCES
  sessions(address), PRIMARY KEY(scope,name,address), FOREIGN KEY(scope,name) REFERENCES route_names(scope,name));
CREATE TABLE directory_audit (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, name TEXT, version INTEGER NOT NULL,
  action TEXT NOT NULL, actor TEXT NOT NULL, changed_at TEXT NOT NULL, snapshot TEXT NOT NULL);
CREATE TABLE idempotency (sender_address TEXT NOT NULL REFERENCES sessions(address), request_id TEXT NOT NULL,
  digest TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY
  KEY(sender_address,request_id));
CREATE INDEX idempotency_expiry_idx ON idempotency(created_at);

INSERT INTO schema_meta VALUES
  (4);

INSERT INTO sessions VALUES
  ('47c1753a-b315-4cfa-a418-308994d88cc4', 'codex', 'v4', 'codex', '@3BYXD', NULL, NULL, 1, 'codex-test',
    '9ee83b23-c4d0-46f2-9a25-7b88bdab2df5', 1, 1, '2026-11-01T00:00:00.000Z'),
  ('9bfdc38e-ed72-41a8-a96c-f245ed7bd633', 'claude', 'v4', 'claude', '@KBCPJ', NULL, NULL, 0, 'claude-test',
    'a1232fda-d61f-4f39-ba12-ca440d02450f', 1, 1, '2026-11-01T00:00:00.000Z'),
  ('28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd', 'qoder', 'v4', 'qoder', '@8KZ4R', NULL, NULL, 1, 'qoder-test',
    '7d9a04a2-f6d0-42a1-9d18-aad1bc8c021d', 1, 1, '2026-11-01T00:00:00.000Z');

INSERT INTO messages VALUES
  ('10101010-1010-4010-8010-101010101010', '47c1753a-b315-4cfa-a418-308994d88cc4', 'lead', 'PING', NULL,
    'c1d91afc30711bcae3cff84c372649b7bc38c77728fa2917ce1d6a6159169b59', '2026-11-01T00:00:00.000Z', 'review', 1, 'unicast'),
  ('93bead67-56e7-45c3-849a-473650180a21', '9bfdc38e-ed72-41a8-a96c-f245ed7bd633', '@3BYXD', 'PONG',
    '10101010-1010-4010-8010-101010101010', '4f381ba39414bb4857885d9e581d1a796fa1f24fd52f691e779e59604a4ed7b0',
    '2026-11-01T00:00:00.000Z', NULL, NULL, 'unicast');

INSERT INTO deliveries VALUES
  ('10101010-1010-4010-8010-101010101010', '9bfdc38e-ed72-41a8-a96c-f245ed7bd633', 'accepted', 1,
    '15d19c06-79c0-49c6-a69d-ce82e37dff97', 'native-input-accepted', 1),
  ('93bead67-56e7-45c3-849a-473650180a21', '47c1753a-b315-4cfa-a418-308994d88cc4', 'pending', 0, NULL, NULL, 1);

INSERT INTO attempts VALUES
  ('15d19c06-79c0-49c6-a69d-ce82e37dff97', '10101010-1010-4010-8010-101010101010', '9bfdc38e-ed72-41a8-a96c-f245ed7bd633',
    'a1232fda-d61f-4f39-ba12-ca440d02450f', 1, 'accepted', 'native-input-accepted', '2026-11-01T00:00:00.000Z',
    '2026-11-01T00:00:00.000Z');

INSERT INTO handoffs VALUES
  ('9bfdc38e-ed72-41a8-a96c-f245ed7bd633', 'claude-test', 'claim-1', '15d19c06-79c0-49c6-a69d-ce82e37dff97', 'started');

INSERT INTO route_scopes VALUES
  ('review', 1, 'local-admin', '2026-11-01T00:00:00.000Z');

INSERT INTO route_members VALUES
  ('review', '28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd', 0),
  ('review', '47c1753a-b315-4cfa-a418-308994d88cc4', 1),
  ('review', '9bfdc38e-ed72-41a8-a96c-f245ed7bd633', 0);

INSERT INTO route_names VALUES
  ('review', 'lead', 2, 'unicast', 0, 'local-admin', '2026-11-01T00:00:00.000Z');

INSERT INTO route_targets VALUES
  ('review', 'lead', '28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd');

INSERT INTO directory_audit VALUES
  (1, 'review', NULL, 1, 'scope-set', 'local-admin', '2026-11-01T00:00:00.000Z',
    '{"members":["28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd","47c1753a-b315-4cfa-a418-308994d88cc4","9bfdc38e-ed72-41a8-a96c-f245ed7bd633"],"defaults":["47c1753a-b315-4cfa-a418-308994d88cc4"]}'),
  (2, 'review', 'lead', 1, 'name-set', 'local-admin', '2026-11-01T00:00:00.000Z',
    '{"mode":"unicast","targets":["9bfdc38e-ed72-41a8-a96c-f245ed7bd633"]}'),
  (3, 'review', 'lead', 2, 'name-set', 'local-admin', '2026-11-01T00:00:00.000Z',
    '{"mode":"unicast","targets":["28ff59a5-269b-42ee-a20c-4fbd2ba0bfcd"]}');

INSERT INTO idempotency VALUES
  ('47c1753a-b315-4cfa-a418-308994d88cc4', '10101010-1010-4010-8010-101010101010',
    'c1d91afc30711bcae3cff84c372649b7bc38c77728fa2917ce1d6a6159169b59', '2026-11-01T00:00:00.000Z',
    '{"accepted":true,"id":"10101010-1010-4010-8010-101010101010","messageId":"10101010-1010-4010-8010-101010101010","target":"lead","body":"PING",' ||
    '"recipientCount":1,"queuedCount":1,"failedCount":0,' ||
    '"deliveries":[{"recipientAddress":"9bfdc38e-ed72-41a8-a96c-f245ed7bd633","state":"pending","attemptCount":0,"attemptId":null,"detail":null}],' ||
    '"resolution":{"kind":"name","target":"lead","scope":"review","name":"lead","mode":"unicast","version":1,"targets":["9bfdc38e-ed72-41a8-a96c-f245ed7bd633"]},' ||
    '"delivery":{"recipientAddress":"9bfdc38e-ed72-41a8-a96c-f245ed7bd633","state":"pending","attemptCount":0,"attemptId":null,"detail":null}}'),
  ('9bfdc38e-ed72-41a8-a96c-f245ed7bd633', '10101010-1010-4010-8010-101010101010',
    '4f381ba39414bb4857885d9e581d1a796fa1f24fd52f691e779e59604a4ed7b0', '2026-11-01T00:00:00.000Z',
    '{"accepted":true,"id":"93bead67-56e7-45c3-849a-473650180a21","messageId":"93bead67-56e7-45c3-849a-473650180a21","target":"@3BYXD","body":"PONG",' ||
    '"recipientCount":1,"queuedCount":1,"failedCount":0,' ||
    '"deliveries":[{"recipientAddress":"47c1753a-b315-4cfa-a418-308994d88cc4","state":"pending","attemptCount":0,"attemptId":null,"detail":null}],' ||
    '"resolution":{"kind":"reply","target":"@3BYXD","mode":"unicast","targets":["47c1753a-b315-4cfa-a418-308994d88cc4"]},' ||
    '"delivery":{"recipientAddress":"47c1753a-b315-4cfa-a418-308994d88cc4","state":"pending","attemptCount":0,"attemptId":null,"detail":null},' ||
    '"replyTo":"10101010-1010-4010-8010-101010101010"}'),
  ('47c1753a-b315-4cfa-a418-308994d88cc4', 'refused', 'c1d91afc30711bcae3cff84c372649b7bc38c77728fa2917ce1d6a6159169b59',
    '2026-11-01T00:00:00.000Z', '{"error":{"status":409,"code":"recipient-left"}}');
