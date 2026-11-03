const assert = require("node:assert/strict");
const test = require("node:test");
const jwt = require("jsonwebtoken");
const passport = require("../src/config/passport.config");
const bcrypt = require("bcrypt");
const authService = require("../src/service/auth.service");
const repository = require("../src/repositories/User.repository");
const User = require("../src/models/User");
const { sequelize } = require("../src/config/database.config");
const ses = require("../src/config/aws.config");
const { sendMail } = require("../src/utils/helpers/mail.helper");
const { setEnv } = require("./helpers");

test("user repository delegates reads, writes, updates and missing-user cases", async (t) => {
  const instance = {
    update: t.mock.fn(async function (updates) {
      Object.assign(this, updates);
      return this;
    }),
    id: "user-1",
  };
  const findOne = t.mock.method(User, "findOne", async () => instance);
  const findByPk = t.mock.method(User, "findByPk", async () => instance);
  const create = t.mock.method(User, "create", async (attributes) => attributes);

  assert.equal(await repository.findOne({ email: "user@example.com" }), instance);
  assert.deepEqual(findOne.mock.calls[0].arguments[0], { where: { email: "user@example.com" } });
  assert.equal(await repository.find(), instance);
  assert.deepEqual(findOne.mock.calls[1].arguments[0], { where: {} });

  const updated = await repository.updateById("user-1", { name: "Ada" });
  assert.equal(updated, instance);
  assert.equal(instance.name, "Ada");
  assert.deepEqual(findByPk.mock.calls[0].arguments[0], "user-1");

  findByPk.mock.mockImplementation(async () => null);
  assert.equal(await repository.updateById("missing", { name: "No one" }), null);
  assert.deepEqual(await repository.create({ email: "user@example.com" }), {
    email: "user@example.com",
  });
  assert.deepEqual(create.mock.calls[0].arguments[0], { email: "user@example.com" });
});

test("User model configures PostgreSQL-compatible fields and table options", () => {
  assert.equal(User.tableName, "users");
  assert.equal(User.options.timestamps, true);
  assert.equal(User.options.underscored, true);
  assert.equal(User.rawAttributes.id.primaryKey, true);
  assert.equal(User.rawAttributes.avatar.type.key, "JSONB");
  assert.equal(User.rawAttributes.email.allowNull, false);
  assert.equal(User.rawAttributes.email.unique, true);
});

test("PostgreSQL connection helper authenticates the Sequelize instance", async (t) => {
  const authenticate = t.mock.method(sequelize, "authenticate", async () => undefined);
  await require("../src/config/database.config").connectDatabase();
  assert.equal(authenticate.mock.callCount(), 1);
});

test("DATABASE_URL configures Sequelize with the PostgreSQL dialect and SSL settings", async (t) => {
  const configPath = require.resolve("../src/config/database.config");
  const originalModule = require.cache[configPath];
  setEnv(t, {
    DATABASE_URL: "postgres://test_user:test_password@localhost:5432/test_database",
    DB_SSL: "true",
  });
  delete require.cache[configPath];
  const databaseConfig = require(configPath);

  t.after(async () => {
    await databaseConfig.sequelize.close();
    require.cache[configPath] = originalModule;
  });

  assert.equal(databaseConfig.sequelize.getDialect(), "postgres");
  assert.equal(databaseConfig.sequelize.config.database, "test_database");
  assert.deepEqual(databaseConfig.sequelize.options.dialectOptions.ssl, {
    require: true,
    rejectUnauthorized: false,
  });
});

test("Passport local strategy handles unknown users, Google accounts, bad passwords and errors", async (t) => {
  const strategy = passport._strategy("login");
  let lookupResult = null;
  let lookupError = null;
  let passwordValid = false;
  t.mock.method(require("../src/repositories/User.repository"), "find", async () => {
    if (lookupError) throw lookupError;
    return lookupResult;
  });
  t.mock.method(bcrypt, "compare", async () => passwordValid);

  const verify = (email, password) => new Promise((resolve) => {
    strategy._verify(email, password, (error, user, info) => resolve({ error, user, info }));
  });

  let result = await verify("missing@example.com", "password");
  assert.equal(result.user, false);
  assert.equal(result.info.message, "User not found");

  lookupResult = { email: "google@example.com", googleId: "google-id", password: null };
  result = await verify(lookupResult.email, "password");
  assert.equal(result.user, false);
  assert.match(result.info.message, /signed up using Google/);

  lookupResult = { email: "user@example.com", password: "hash" };
  result = await verify(lookupResult.email, "incorrect");
  assert.equal(result.user, false);
  assert.equal(result.info.message, "Invalid Password");

  passwordValid = true;
  result = await verify(lookupResult.email, "correct");
  assert.equal(result.user, lookupResult);
  assert.equal(result.info.message, "Logged in Successfully");

  lookupError = new Error("database failure");
  result = await verify("user@example.com", "password");
  assert.equal(result.error, lookupError);
});

test("auth service delegates authentication, login, repository and mail operations", async (t) => {
  const user = { id: "user-1" };
  let authenticate = (done) => done(null, user);
  t.mock.method(passport, "authenticate", (strategy, options, done) => (req, res, next) => authenticate(done));
  assert.equal(await authService.authenticateUser({}, "login"), user);

  authenticate = (done) => done(new Error("strategy failed"));
  await assert.rejects(authService.authenticateUser({}, "login"), /strategy failed/);

  authenticate = (done) => done(null, false, { message: "denied" });
  await assert.rejects(authService.authenticateUser({}, "login"), { message: "denied" });

  const loginRequest = { login: null };
  loginRequest.login = (actualUser, options, done) => done(null);
  await authService.loginUser(loginRequest, user);
  assert.equal(loginRequest.login instanceof Function, true);

  await assert.rejects(
    authService.loginUser({ login: (actualUser, options, done) => done(new Error("login failed")) }, user),
    /login failed/
  );

  const findOne = t.mock.method(require("../src/repositories").UserRepo, "findOne", async () => user);
  const find = t.mock.method(require("../src/repositories").UserRepo, "find", async () => user);
  const updateById = t.mock.method(require("../src/repositories").UserRepo, "updateById", async () => user);
  const create = t.mock.method(require("../src/repositories").UserRepo, "create", async () => user);

  assert.equal(await authService.findUser({ id: user.id }), user);
  assert.deepEqual(findOne.mock.calls[0].arguments[0], { id: user.id });
  assert.equal(await authService.updateUser(user.id, { name: "Ada" }), user);
  assert.deepEqual(updateById.mock.calls[0].arguments, [user.id, { name: "Ada" }]);
  assert.equal(await authService.createUser({ email: "user@example.com" }), user);
  assert.deepEqual(create.mock.calls[0].arguments[0], { email: "user@example.com" });
  assert.equal(await authService.findUser({ email: "user@example.com" }), user);
  assert.equal(find.mock.callCount(), 0);

  const sent = { MessageId: "mail-1" };
  t.mock.method(ses, "sendEmail", () => ({ promise: async () => sent }));
  assert.equal(await authService.sendMailToUser({
    recipientEmail: "user@example.com",
    templateData: { resetUrl: "https://example.test/reset/token" },
  }), sent);
});

test("auth service signs access tokens with configured signing options", async (t) => {
  const secret = "service-token-secret";
  setEnv(t, {
    ACCESS_TOKEN_PRIVATE_KEY: secret,
    ACCESS_TOKEN_EXPIRATION: "1h",
    ACCESS_TOKEN_ALGORITHM: "HS256",
  });
  const token = await authService.generateAndSetUserTokens({ id: "user-1" });
  assert.deepEqual(jwt.verify(token, secret, { algorithms: ["HS256"] }).id, "user-1");
});

test("mail helper builds a reset email and sends it through SES", async (t) => {
  let parameters;
  const result = { MessageId: "message-1" };
  t.mock.method(ses, "sendEmail", (params) => {
    parameters = params;
    return { promise: async () => result };
  });
  setEnv(t, { SES_SENDER: "noreply@example.com" });

  assert.equal(await sendMail({
    recipientEmail: "person@example.com",
    templateData: { resetUrl: "https://example.test/reset/abc" },
  }), result);
  assert.equal(parameters.Source, "noreply@example.com");
  assert.deepEqual(parameters.Destination.ToAddresses, ["person@example.com"]);
  assert.match(parameters.Message.Body.Html.Data, /https:\/\/example\.test\/reset\/abc/);
});
