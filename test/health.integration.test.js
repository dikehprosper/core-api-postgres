const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const { sequelize } = require("../src/config/database.config");
const healthRoutes = require("../src/routes/health.route");
const { withHttpServer } = require("./helpers");

test("health endpoint reports API and PostgreSQL availability", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(sequelize, "authenticate", async () => undefined);
  const app = express();
  app.use("/", healthRoutes);

  await withHttpServer(app, async (baseUrl) => {
    const response = await fetch(baseUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      message: "This app API is currently running",
      baseUrl: "YOUR_APP_LIVE_URL",
      database: "PostgreSQL",
      status: "live",
    });
  });
});

test("health endpoint returns an error when PostgreSQL is unavailable", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(sequelize, "authenticate", async () => {
    throw new Error("database unavailable");
  });
  const app = express();
  app.use("/", healthRoutes);

  await withHttpServer(app, async (baseUrl) => {
    const response = await fetch(baseUrl);
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.status, "error");
    assert.equal(body.error, "database unavailable");
  });
});
