const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const { once } = require("node:events");
const { Pool } = require("pg");
const { createDatabasePool, runMigrations } = require("../src/database");
const { createAppState, createHandler, ensureDurableDemoData } = require("../src/app");
const { AuthenticationService } = require("../src/services/authenticationService");

const shouldRun = process.env.DATABASE_URL && process.env.RUN_POSTGRES_TESTS === "1";
const TEST_DATABASE_NAME = "scheduling_platform_test";
const TEST_DATABASE_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function request(server, method, path, body = undefined, token = null) {
  return new Promise((resolve, reject) => {
    const address = server.address();
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port: address.port,
      method,
      path,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
    }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => {
        let parsed;
        try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = data; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startServer(state, authenticationService) {
  const server = http.createServer(createHandler(state, {
    allowDevelopmentBypass: false,
    allowPreviewDemoLogin: true
  }));
  server.listen(0);
  await once(server, "listening");
  return server;
}

test("preview demo appointments persist across independent server instances", { skip: !shouldRun }, async () => {
  const baseUrl = new URL(process.env.DATABASE_URL);
  assert.equal(baseUrl.pathname, `/${TEST_DATABASE_NAME}`, "PostgreSQL integration tests must use the dedicated test database");
  assert.ok(TEST_DATABASE_HOSTS.has(baseUrl.hostname), "PostgreSQL integration tests must use an isolated loopback service");

  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    VERCEL_ENV: process.env.VERCEL_ENV,
    PREVIEW_DEMO_MODE: process.env.PREVIEW_DEMO_MODE,
    AUTH_SECRET: process.env.AUTH_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_SSL: process.env.DATABASE_SSL
  };
  const adminPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
  const databaseName = `scheduling_platform_preview_${randomUUID().replaceAll("-", "")}`;
  let databaseCreated = false;
  const pools = [];
  const servers = [];
  process.env.NODE_ENV = "production";
  process.env.VERCEL_ENV = "preview";
  process.env.PREVIEW_DEMO_MODE = "true";
  process.env.AUTH_SECRET = "preview-demo-persistence-test-secret-at-least-32-bytes";
  process.env.DATABASE_SSL = "false";

  try {
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const isolatedUrl = new URL(previous.DATABASE_URL);
    isolatedUrl.pathname = `/${databaseName}`;

    const authenticationService = new AuthenticationService({ secret: process.env.AUTH_SECRET });
    const createInstance = async () => {
      const databasePool = createDatabasePool({
        databaseUrl: isolatedUrl.toString(),
        ssl: false,
        max: 2,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 5000
      });
      pools.push(databasePool);
      await runMigrations(databasePool);
      const state = createAppState({ authenticationService, databasePool });
      await ensureDurableDemoData(state);
      const server = await startServer(state, authenticationService);
      servers.push(server);
      return server;
    };

    const firstInstance = await createInstance();
    const secondInstance = await createInstance();

    const login = await request(firstInstance, "POST", "/api/auth/dev-login");
    assert.equal(login.status, 200);
    const token = login.body.token;
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const start = today.toISOString();
    const end = new Date(today.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const availabilityPath = `/api/availability?durationMinutes=90&services=AMP,WX&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;

    const workOrder = await request(firstInstance, "POST", "/api/work-orders", {
      id: "preview-persistent-work-order",
      jobId: "job-1",
      title: "Persistent preview demo work order"
    }, token);
    assert.equal(workOrder.status, 201, JSON.stringify(workOrder.body));

    const available = await request(
      firstInstance,
      "GET",
      availabilityPath,
      undefined,
      token
    );
    assert.equal(available.status, 200);
    assert.ok(available.body.length > 0);
    const slot = available.body[0];

    const created = await request(secondInstance, "POST", "/api/appointments", {
      id: "preview-persistent-appointment",
      clientId: "client-1",
      propertyId: "property-1",
      workOrderId: "preview-persistent-work-order",
      serviceIds: ["AMP", "WX"],
      memberIds: [slot.resourceId],
      startTime: slot.startTime,
      endTime: slot.endTime
    }, token);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, "scheduled");

    const listedFromFirst = await request(firstInstance, "GET", "/api/appointments", undefined, token);
    const listedFromSecond = await request(secondInstance, "GET", "/api/appointments", undefined, token);
    for (const result of [listedFromFirst, listedFromSecond]) {
      assert.equal(result.status, 200);
      assert.equal(result.body.length, 1);
      assert.equal(result.body[0].id, "preview-persistent-appointment");
      assert.equal(result.body[0].clientId, "client-1");
      assert.deepEqual(result.body[0].memberIds, ["auditor-1"]);
      assert.equal(result.body[0].workOrderId, "preview-persistent-work-order");
    }

    const availabilityAfterBooking = await request(
      secondInstance,
      "GET",
      availabilityPath,
      undefined,
      token
    );
    assert.equal(availabilityAfterBooking.status, 200);
    assert.ok(availabilityAfterBooking.body.every(slot =>
      new Date(slot.endTime) <= new Date(created.body.startTime) ||
      new Date(slot.startTime) >= new Date(created.body.endTime)
    ), "persisted appointments must be excluded from subsequent availability results");
  } finally {
    for (const server of servers.reverse()) {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    for (const pool of pools.reverse()) await pool.end();
    if (databaseCreated) await adminPool.query(`DROP DATABASE "${databaseName}"`);
    await adminPool.end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
