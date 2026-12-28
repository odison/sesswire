import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, openSync, readSync, unlinkSync } from 'node:fs'
import { normalizeNodeId } from './identity.js'
import { PRODUCT_ID_MAX_LENGTH } from './products.js'

export const SCHEMA_VERSION = 9

const membershipSchema = `CREATE TABLE membership_epochs (
  address TEXT PRIMARY KEY NOT NULL REFERENCES sessions(address),
  epoch INTEGER NOT NULL CHECK(epoch > 0)
);`

const nicknameSchema = `
CREATE TABLE nicknames (
  address TEXT PRIMARY KEY NOT NULL REFERENCES sessions(address),
  name TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  requested_name TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE nickname_audit (
  id INTEGER PRIMARY KEY,
  action TEXT NOT NULL,
  name TEXT NOT NULL,
  from_address TEXT REFERENCES sessions(address),
  to_address TEXT REFERENCES sessions(address),
  actor TEXT NOT NULL,
  changed_at TEXT NOT NULL
);`

// Only local sessions have a runtime and a native identity. A remote endpoint
// may have the same short code (or even the same address) on another node.
const nodeSchema = `
CREATE TABLE local_node (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), node_id TEXT NOT NULL
);
CREATE TABLE endpoints (
  endpoint_key TEXT PRIMARY KEY NOT NULL,
  home_node_id TEXT NOT NULL,
  address TEXT NOT NULL,
  shortcode TEXT NOT NULL COLLATE NOCASE,
  UNIQUE(home_node_id, address), UNIQUE(home_node_id, shortcode)
);`

const identitySchema = `
CREATE TRIGGER register_local_session AFTER INSERT ON sessions BEGIN
  INSERT INTO endpoints(endpoint_key, home_node_id, address, shortcode)
    VALUES (NEW.address, (SELECT node_id FROM local_node), NEW.address, NEW.shortcode);
END;
CREATE TABLE message_origins (
  local_message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),
  origin_node_id TEXT NOT NULL,
  origin_message_id TEXT NOT NULL,
  UNIQUE(origin_node_id, origin_message_id)
);
CREATE TRIGGER register_local_message AFTER INSERT ON messages
WHEN EXISTS (SELECT 1 FROM sessions WHERE address=NEW.sender_address) BEGIN
  INSERT INTO message_origins(local_message_id, origin_node_id, origin_message_id)
    VALUES (NEW.id, (SELECT node_id FROM local_node), NEW.id);
END;`

// New databases and migrations use exactly the same definitions. The foreign
// keys below always name the final tables, including the self-reference in messages.
const tables = {
  sessions: `(
  address TEXT PRIMARY KEY,
  product TEXT NOT NULL CHECK (typeof(product) = 'text' AND length(product) BETWEEN 1 AND ${PRODUCT_ID_MAX_LENGTH}
    AND instr(product,char(0)) = 0 AND product NOT GLOB '*[^a-z0-9-]*' AND substr(product,1,1) GLOB '[a-z]'),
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
  left_at TEXT,
  UNIQUE(product, namespace, native_id)
)`,
  messages: `(
  id TEXT PRIMARY KEY,
  sender_address TEXT NOT NULL REFERENCES endpoints(endpoint_key),
  original_target TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT REFERENCES messages(id),
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolution_scope TEXT, resolution_version INTEGER, resolution_mode TEXT, resolution_kind TEXT
)`,
  deliveries: `(
  message_id TEXT NOT NULL REFERENCES messages(id),
  recipient_address TEXT NOT NULL REFERENCES endpoints(endpoint_key),
  state TEXT NOT NULL CHECK (state IN ('pending','accepted','failed','unknown')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_id TEXT,
  detail TEXT,
  participant INTEGER NOT NULL DEFAULT 1 CHECK(participant IN (0,1)),
  remote_grant_id TEXT, peer_grant_id TEXT, sender_epoch INTEGER,
  PRIMARY KEY(message_id, recipient_address)
)`,
  route_members: `(
  scope TEXT NOT NULL REFERENCES route_scopes(scope), address TEXT NOT NULL REFERENCES endpoints(endpoint_key),
  is_default INTEGER NOT NULL CHECK(is_default IN (0,1)), PRIMARY KEY(scope,address)
)`,
  route_targets: `(
  scope TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL REFERENCES endpoints(endpoint_key),
  PRIMARY KEY(scope,name,address), FOREIGN KEY(scope,name) REFERENCES route_names(scope,name)
)`
}

const otherSchema = `
CREATE TABLE IF NOT EXISTS attempts (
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
CREATE TABLE IF NOT EXISTS handoffs (
  recipient_address TEXT NOT NULL REFERENCES sessions(address),
  runtime_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
  phase TEXT NOT NULL CHECK (phase IN ('prepared','started','cancelled')),
  PRIMARY KEY(recipient_address,runtime_id,request_id)
);
CREATE TABLE IF NOT EXISTS idempotency (
  sender_address TEXT NOT NULL REFERENCES sessions(address), request_id TEXT NOT NULL, digest TEXT NOT NULL,
  created_at TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(sender_address,request_id)
);
CREATE INDEX IF NOT EXISTS idempotency_expiry_idx ON idempotency(created_at);
CREATE TABLE IF NOT EXISTS route_scopes (
  scope TEXT PRIMARY KEY, version INTEGER NOT NULL, owner TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS route_names (
  scope TEXT NOT NULL REFERENCES route_scopes(scope), name TEXT NOT NULL, version INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('unicast','group')), deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
  updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(scope,name)
);
CREATE TABLE IF NOT EXISTS directory_audit (
  id INTEGER PRIMARY KEY, scope TEXT NOT NULL, name TEXT, version INTEGER NOT NULL,
  action TEXT NOT NULL, actor TEXT NOT NULL, changed_at TEXT NOT NULL, snapshot TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS route_default_idx ON route_members(address) WHERE is_default=1;
CREATE INDEX IF NOT EXISTS deliveries_pending_idx ON deliveries(state, recipient_address);
CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages(sender_address, created_at);`

function readVersion(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'").get()) return 0
  const versions = db.prepare('SELECT version FROM schema_meta').all()
  if (versions.length !== 1 || !Number.isSafeInteger(versions[0].version)) throw new Error('Invalid database schema metadata')
  const version = versions[0].version
  if (version < 1 || version > SCHEMA_VERSION) throw new Error(`Unsupported database schema version: ${version}`)
  return version
}

// When a supervisor retries a failed migration, do not accumulate another
// full backup for the same database. Compare snapshots in bounded chunks.
function sameSnapshot(candidate, original) {
  const first = openSync(candidate, 'r')
  try {
    const second = openSync(original, 'r')
    try {
      const a = Buffer.allocUnsafe(65536)
      const b = Buffer.allocUnsafe(65536)
      for (;;) {
        const n = readSync(first, a)
        if (readSync(second, b) !== n) return false
        if (!n) return true
        if (!a.subarray(0, n).equals(b.subarray(0, n))) return false
      }
    } finally { closeSync(second) }
  } finally { closeSync(first) }
}

function backup(db, version) {
  const path = db.location()
  if (!path) return
  // A WAL may contain changes absent from the main file. Publish the snapshot
  // only after SQLite and the OS have finished writing it. Never overwrite one.
  const base = `${path}.v${version}.bak`
  const scratch = `${base}.${randomUUID()}.partial`
  const fd = openSync(scratch, 'wx', 0o600)
  try {
    try {
      db.prepare('VACUUM INTO ?').run(scratch)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    try { linkSync(scratch, base) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!sameSnapshot(scratch, base)) linkSync(scratch, `${base}.${randomUUID()}`)
    }
  } finally { unlinkSync(scratch) }
}

function count(db, table) {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
}

function createOrReplace(db, name, columns) {
  if (!columns) {
    db.exec(`CREATE TABLE ${name} ${tables[name]}`)
    return
  }
  // Preserve rowids: pending delivery and history cursors use them to break ties.
  const next = name + '_v5'
  db.exec(`CREATE TABLE ${next} ${tables[name]};
    INSERT INTO ${next}(rowid,${columns}) SELECT rowid,${columns} FROM ${name};`)
  if (count(db, name) !== count(db, next)) throw new Error(`Migration lost rows in ${name}`)
  db.exec(`DROP TABLE ${name}; ALTER TABLE ${next} RENAME TO ${name};`)
}

function install(db, version, nodeId) {
  if (!version) db.exec('CREATE TABLE schema_meta (version INTEGER NOT NULL)')
  db.exec(nodeSchema)
  db.prepare('INSERT INTO local_node(singleton,node_id) VALUES(1,?)').run(nodeId)
  // v1 limited products to two; v2+ already has the open product constraint.
  if (version < 2) createOrReplace(db, 'sessions', version &&
    'address,product,namespace,native_id,shortcode,display_name,project_path,joined,runtime_id,binding_id,generation,online,seen_at')
  else db.exec('ALTER TABLE sessions ADD COLUMN left_at TEXT')
  db.prepare('INSERT INTO endpoints(endpoint_key,home_node_id,address,shortcode) SELECT address,?,address,shortcode FROM sessions').run(nodeId)

  const hasDirectory = version >= 4
  createOrReplace(db, 'messages', version && ('id,sender_address,original_target,body,reply_to,fingerprint,created_at' +
    (hasDirectory ? ',resolution_scope,resolution_version,resolution_mode' : '')))
  createOrReplace(db, 'deliveries', version && ('message_id,recipient_address,state,attempt_count,last_attempt_id,detail' +
    (hasDirectory ? ',participant' : '')))
  createOrReplace(db, 'route_members', hasDirectory && 'scope,address,is_default')
  createOrReplace(db, 'route_targets', hasDirectory && 'scope,name,address')
  db.exec(otherSchema)
  db.exec(identitySchema)
  db.exec(membershipSchema)
  db.exec(nicknameSchema)
  db.prepare('INSERT INTO message_origins(local_message_id,origin_node_id,origin_message_id) SELECT id,?,id FROM messages').run(nodeId)
  if (count(db, 'sessions') !== count(db, 'endpoints') || count(db, 'messages') !== count(db, 'message_origins')) {
    throw new Error('Incomplete migration of local identities')
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database migration failed foreign key check')
  db.prepare(version ? 'UPDATE schema_meta SET version=?' : 'INSERT INTO schema_meta(version) VALUES(?)').run(SCHEMA_VERSION)
}

export function writeTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function initializeSchema(db, requestedNodeId) {
  const nodeId = ensureTables(db, requestedNodeId)
  // The sender-first index cannot seek a date across senders. SQLite includes
  // rowid as the tie-breaker, so this also covers the history cursor order.
  db.exec('CREATE INDEX IF NOT EXISTS messages_created_idx ON messages(created_at)')
  // A history filter checks one message at a time. The pending-queue index
  // starts with state and can scan every delivery in that state for each row.
  db.exec('CREATE INDEX IF NOT EXISTS deliveries_message_state_idx ON deliveries(message_id,state,recipient_address)')
  return nodeId
}

function ensureTables(db, requestedNodeId) {
  const configured = requestedNodeId === undefined ? undefined : normalizeNodeId(requestedNodeId)
  const version = readVersion(db)
  if (version >= 5) {
    const nodeId = normalizeNodeId(db.prepare('SELECT node_id FROM local_node WHERE singleton=1').get()?.node_id)
    if (configured && nodeId !== configured) throw new Error('Database node ID does not match configured node ID')
    if (version < SCHEMA_VERSION) {
      const before = db.prepare('PRAGMA data_version').get().data_version
      backup(db, version)
      writeTransaction(db, () => {
        if (before !== db.prepare('PRAGMA data_version').get().data_version) throw new Error('Database changed during backup; retry migration')
        if (version < 6) db.exec(membershipSchema)
        if (version < 7) {
          db.exec(`ALTER TABLE deliveries ADD COLUMN remote_grant_id TEXT;
            ALTER TABLE deliveries ADD COLUMN peer_grant_id TEXT;
            ALTER TABLE deliveries ADD COLUMN sender_epoch INTEGER;`)
          // Older queues did not persist the original grants. Never send under a
          // replacement grant, or claim failure when the previous ACK may be lost.
          db.prepare(`UPDATE deliveries SET state='unknown',detail='remote-grant-expired'
            WHERE state='pending' AND recipient_address IN (
              SELECT endpoint_key FROM endpoints WHERE home_node_id<>?
            )`).run(nodeId)
        }
        if (version < 8) {
          db.exec('ALTER TABLE messages ADD COLUMN resolution_kind TEXT')
          db.exec(nicknameSchema)
        }
        if (version < 9) {
          // The epoch proves a leave, but its time was not recorded. Use the
          // migration time only for sessions that have not since rejoined.
          db.exec(`ALTER TABLE sessions ADD COLUMN left_at TEXT;
            UPDATE sessions SET left_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE joined=0 AND address IN (SELECT address FROM membership_epochs)`)
        }
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database migration failed foreign key check')
        db.prepare('UPDATE schema_meta SET version=?').run(SCHEMA_VERSION)
      })
    }
    return nodeId
  }

  const nodeId = configured ?? randomUUID()
  const dataVersion = db.prepare('PRAGMA data_version').get().data_version
  if (version) backup(db, version)
  // Altering parents in place would rewrite the references in attempts and
  // handoffs. Rebuild under the original names and check all FKs before commit.
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    writeTransaction(db, () => {
      if (dataVersion !== db.prepare('PRAGMA data_version').get().data_version) throw new Error('Database changed during backup; retry migration')
      install(db, version, nodeId)
    })
  } finally { db.exec('PRAGMA foreign_keys = ON') }
  return nodeId
}
