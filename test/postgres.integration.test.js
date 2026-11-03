const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");

test("PostgreSQL user model creates, reads, and updates a user in an isolated schema", {
  skip: process.env.TEST_DATABASE_URL ? false : "Set TEST_DATABASE_URL to run PostgreSQL integration tests",
}, async () => {
  const { Sequelize } = require("sequelize");
  const User = require("../src/models/User");
  const testSequelize = new Sequelize(process.env.TEST_DATABASE_URL, {
    dialect: "postgres",
    logging: false,
  });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;

  try {
    await testSequelize.createSchema(schema);
    const ScopedUser = testSequelize.define("User", User.rawAttributes, {
      tableName: "users",
      timestamps: true,
      underscored: true,
      schema,
    });
    await ScopedUser.sync();

    const created = await ScopedUser.create({
      email: `test-${randomUUID()}@example.test`,
      name: "Test User",
    });
    const fetched = await ScopedUser.findByPk(created.id);
    assert.equal(fetched.email, created.email);

    await fetched.update({ name: "Updated Test User" });
    assert.equal((await ScopedUser.findByPk(created.id)).name, "Updated Test User");
    assert.equal(testSequelize.getDialect(), "postgres");
  } finally {
    try {
      await testSequelize.dropSchema(schema, { cascade: true });
    } finally {
      await testSequelize.close();
    }
  }
});
