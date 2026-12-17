const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {
  getDatabaseConfig,
  withTransaction,
  runMigrations
} = require("../src/database");

test("database configuration fails closed without DATABASE_URL", () => {
  assert.equal(getDatabaseConfig({}).databaseUrl, null);
  assert.throws(() => require("../src/database").createDatabasePool(getDatabaseConfig({})), /DATABASE_URL is required/);
});

test("database configuration defaults to verified TLS and bounded pool settings", () => {
  const config = getDatabaseConfig({
    DATABASE_URL: "postgres://example.invalid/app",
    DATABASE_POOL_MAX: "7",
    DATABASE_IDLE_TIMEOUT_MS: "12000",
    DATABASE_CONNECTION_TIMEOUT_MS: "3000"
  });
  assert.equal(config.max, 7);
  assert.equal(config.idleTimeoutMillis, 12000);
  assert.equal(config.connectionTimeoutMillis, 3000);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
});

test("transaction helper establishes tenant and user context and rolls back failures", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql === "SELECT set_config('app.action', $1, true)") throw new Error("boom");
    },
    release() { calls.push({ release: true }); }
  };
  const pool = { connect: async () => client };
  await assert.rejects(
    () => withTransaction(pool, { organizationId: "org-a", userId: "user-a", action: "test.action" }, async () => "ok"),
    /boom/
  );
  assert.equal(calls[0].sql, "BEGIN");
  assert.deepEqual(calls[1].params, ["org-a"]);
  assert.deepEqual(calls[2].params, ["user-a"]);
  assert.deepEqual(calls[3].params, ["test.action"]);
  assert.equal(calls[4].sql, "ROLLBACK");
  assert.deepEqual(calls[5], { release: true });
});

test("transaction helper commits successful work", async () => {
  const calls = [];
  const client = {
    async query(sql, params) { calls.push({ sql, params }); },
    release() { calls.push({ release: true }); }
  };
  const pool = { connect: async () => client };
  const result = await withTransaction(pool, { organizationId: "org-a" }, async db => {
    assert.equal(db, client);
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(calls.at(-2).sql, "COMMIT");
  assert.deepEqual(calls.at(-1), { release: true });
});

test("migration runner serializes concurrent startup attempts with a session advisory lock", async t => {
  const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduling-migrations-"));
  t.after(() => fs.rmSync(migrationsDir, { recursive: true, force: true }));
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: sql.trim(), params });
      return { rowCount: 0, rows: [] };
    },
    release() { calls.push({ release: true }); }
  };
  await runMigrations({ connect: async () => client }, migrationsDir);
  assert.equal(calls[0].sql, "SELECT pg_advisory_lock($1::bigint)");
  assert.deepEqual(calls[0].params, [721031001234]);
  assert.ok(calls.some(call => call.sql === "SELECT pg_advisory_unlock($1::bigint)"));
  assert.deepEqual(calls.at(-1), { release: true });
});

test("persistence migration contains tenant RLS and replay-safe storage constraints", () => {
  const sql = fs.readFileSync(path.join(__dirname, "../migrations/001_secure_persistence_foundation.sql"), "utf8");
  for (const table of ["audit_events", "domain_events", "event_outbox", "notifications", "field_execution_operations"]) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`CREATE POLICY ${table}_tenant_isolation`));
  }
  assert.match(sql, /UNIQUE \(organization_id, delivery_key\)/);
  assert.match(sql, /PRIMARY KEY \(organization_id, operation_id\)/);
  assert.match(sql, /UNIQUE \(organization_id, event_id\)/);
  assert.match(sql, /audit events are append-only/);
});


test("identity migration establishes durable provider-neutral identity and tenant-scoped membership permissions", () => {
  const sql = fs.readFileSync(path.join(__dirname, "../migrations/010_identity_foundation.sql"), "utf8");
  for (const table of ["organization_memberships", "organization_roles", "membership_roles", "role_permissions"]) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`CREATE POLICY ${table}_tenant_isolation`));
  }
  assert.match(sql, /PRIMARY KEY \(provider, issuer, subject\)/);
  assert.match(sql, /PRIMARY KEY \(organization_id, user_id\)/);
  assert.match(sql, /FOREIGN KEY \(organization_id, user_id\)/);
  assert.match(sql, /FOREIGN KEY \(organization_id, role_id\)/);
  assert.match(sql, /CHECK \(status IN \('active', 'inactive', 'suspended'\)\)/);
});

test("combined migration sequence keeps every numeric version unique and ordered", () => {
  const files = fs.readdirSync(path.join(__dirname, "../migrations")).filter(name => name.endsWith(".sql")).sort();
  const versions = files.map(name => Number(name.match(/^(\d+)_/)?.[1]));
  assert.ok(versions.every(Number.isInteger));
  assert.equal(new Set(versions).size, versions.length);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
  assert.equal(files.find(name => name.startsWith("009_")), "009_status_configuration_persistence.sql");
  assert.equal(files.find(name => name.startsWith("010_")), "010_identity_foundation.sql");
  assert.equal(files.find(name => name.startsWith("011_")), "011_notifications_event_outbox_persistence.sql");
  assert.equal(files.find(name => name.startsWith("012_")), "012_notification_delivery_worker.sql");
  assert.equal(files.find(name => name.startsWith("013_")), "013_notification_configuration_persistence.sql");
  const deliveryMigration = fs.readFileSync(path.join(__dirname, "../migrations/011_notifications_event_outbox_persistence.sql"), "utf8");
  assert.match(deliveryMigration, /recipient_type TEXT NOT NULL DEFAULT 'user'/i);
  assert.match(deliveryMigration, /channel TEXT NOT NULL DEFAULT 'in_app'/i);
  assert.match(deliveryMigration, /'dead_letter'/i);
  assert.match(deliveryMigration, /notifications_channel_recipient_check/i);
  assert.match(deliveryMigration, /notifications_external_no_ack_check/i);
  assert.match(deliveryMigration, /idempotency_key IS NOT NULL/i);
  assert.doesNotMatch(deliveryMigration, /UNIQUE \(organization_id, idempotency_key\)/i);
  const configurationMigration = fs.readFileSync(path.join(__dirname, "../migrations/013_notification_configuration_persistence.sql"), "utf8");
  assert.match(configurationMigration, /requires_acknowledgement BOOLEAN NOT NULL DEFAULT false/i);
  assert.match(configurationMigration, /NOT requires_acknowledgement OR allowed_channels \? 'in_app'/i);
  assert.match(configurationMigration, /FOREIGN KEY \(organization_id, notification_id, channel\)/i);
});
