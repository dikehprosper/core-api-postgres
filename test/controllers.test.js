const assert = require("node:assert/strict");
const test = require("node:test");
const bcrypt = require("bcrypt");
const authController = require("../src/controllers/auth.controller");
const userController = require("../src/controllers/user.controller");
const authService = require("../src/service/auth.service");
const { createLogger, createResponse, setEnv } = require("./helpers");

function request(body = {}, extra = {}) {
  return {
    body,
    params: {},
    user: { id: "user-1", email: "user@example.com" },
    log: createLogger().logger,
    ...extra,
  };
}

test("custom login returns a token after authentication and a readable failure otherwise", async (t) => {
  const user = { id: "user-1", email: "user@example.com" };
  let shouldFail = false;
  t.mock.method(authService, "authenticateUser", async () => {
    if (shouldFail) throw { message: "Invalid password" };
    return user;
  });
  t.mock.method(authService, "loginUser", async () => undefined);
  t.mock.method(authService, "generateAndSetUserTokens", async () => "signed-token");

  const success = createResponse();
  await authController.customLogin(request({ email: user.email }), success);
  assert.equal(success.statusCode, 200);
  assert.deepEqual(success.body, { success: true, accessToken: "signed-token" });

  shouldFail = true;
  const failure = createResponse();
  await authController.customLogin(request({ email: user.email }), failure);
  assert.equal(failure.statusCode, 405);
  assert.equal(failure.body.message, "Invalid password");
});

test("signup creates new users, conflicts with duplicates, and sets passwords for Google users", async (t) => {
  let existingUser = null;
  let updatePayload;
  t.mock.method(authService, "findUser", async () => existingUser);
  t.mock.method(authService, "createUser", async (details) => ({
    id: "new-user",
    email: details.email,
  }));
  t.mock.method(authService, "updateUser", async (id, updates) => {
    updatePayload = { id, updates };
    return { id, ...updates };
  });
  t.mock.method(authService, "generateAndSetUserTokens", async () => "signed-token");

  const body = { email: "new@example.com", password: "Strong.pass123!", name: "Ada" };
  const created = createResponse();
  await authController.customSignUp(request(body), created);
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.body, { success: true, accessToken: "signed-token" });

  existingUser = { id: "existing", email: body.email, googleId: "google-id", password: null };
  const linked = createResponse();
  await authController.customSignUp(request(body), linked);
  assert.equal(linked.statusCode, 200);
  assert.equal(updatePayload.id, "existing");
  assert.equal(await bcrypt.compare(body.password, updatePayload.updates.password), true);

  existingUser = { id: "existing", email: body.email, password: "hash" };
  const conflict = createResponse();
  await authController.customSignUp(request(body), conflict);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.message, "User already exists");
});

test("signup reports service failures with an internal server status", async (t) => {
  t.mock.method(authService, "findUser", async () => {
    throw new Error("storage failed");
  });
  const res = createResponse();
  await authController.customSignUp(
    request({ email: "new@example.com", password: "Strong.pass123!", name: "Ada" }),
    res
  );
  assert.equal(res.statusCode, 500);
  assert.equal(res.ended, true);
});

test("Google callback creates a user or updates an existing user", async (t) => {
  let storedUser = null;
  t.mock.method(authService, "findUser", async () => storedUser);
  t.mock.method(authService, "createUser", async (details) => ({
    id: "google-user",
    ...details,
  }));
  t.mock.method(authService, "updateUser", async (id, updates) => ({
    id,
    email: "user@example.com",
    ...updates,
  }));
  t.mock.method(authService, "generateAndSetUserTokens", async () => "google-token");

  const payload = {
    email: "user@example.com",
    sub: "google-id",
    firstName: "Ada",
    emailVerified: true,
    picture: "https://example.test/avatar.png",
  };
  const created = createResponse();
  await authController.googleLoginCallback(request(payload), created);
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.accessToken, "google-token");

  storedUser = { id: "existing", email: payload.email };
  const updated = createResponse();
  await authController.googleLoginCallback(request(payload), updated);
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.accessToken, "google-token");
});

test("Google callback maps service errors to a server error", async (t) => {
  t.mock.method(authService, "findUser", async () => {
    throw new Error("storage failed");
  });
  const res = createResponse();
  await authController.googleLoginCallback(request({ email: "user@example.com" }), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.ended, true);
});

test("forgot-password updates the hashed token and sends a reset email", async (t) => {
  setEnv(t, { FRONTEND_DOMAIN: "https://frontend.example.test" });
  let update;
  let mail;
  t.mock.method(authService, "updateUser", async (id, values) => {
    update = { id, values };
  });
  t.mock.method(authService, "sendMailToUser", async (options) => {
    mail = options;
  });
  t.mock.method(console, "log", () => {});

  const res = createResponse();
  await authController.sendResetlinkToEmail(request({}, {
    user: { id: "user-1", email: "user@example.com" },
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(update.id, "user-1");
  assert.equal(update.values.resetPasswordToken.length, 64);
  assert.ok(update.values.resetPasswordExpire instanceof Date);
  assert.equal(mail.recipientEmail, "user@example.com");
  assert.match(mail.templateData.resetUrl, /^https:\/\/frontend\.example\.test\/reset\/[a-f0-9]{64}$/);
});

test("forgot-password reports update or email failures", async (t) => {
  t.mock.method(authService, "updateUser", async () => {
    throw new Error("storage failed");
  });
  t.mock.method(console, "log", () => {});
  const res = createResponse();
  await authController.sendResetlinkToEmail(request(), res);
  assert.equal(res.statusCode, 500);
});

test("password reset rejects expired tokens and stores a hash for a valid token", async (t) => {
  let matchingUser = null;
  let update;
  t.mock.method(authService, "findUser", async () => matchingUser);
  t.mock.method(authService, "updateUser", async (id, values) => {
    update = { id, values };
  });

  const invalid = createResponse();
  await authController.customResetPassword(
    request({ password: "New.pass123!" }, { params: { token: "expired-token-value" } }),
    invalid
  );
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.message, "Invalid or expired token");

  matchingUser = { id: "user-1" };
  const success = createResponse();
  await authController.customResetPassword(
    request({ password: "New.pass123!" }, { params: { token: "valid-token-value" } }),
    success
  );
  assert.equal(success.statusCode, 200);
  assert.equal(success.body.success, true);
  assert.equal(update.id, "user-1");
  assert.equal(await bcrypt.compare("New.pass123!", update.values.password), true);
  assert.equal(update.values.resetPasswordToken, null);
});

test("password reset reports storage failures", async (t) => {
  t.mock.method(authService, "findUser", async () => {
    throw new Error("storage failed");
  });
  const res = createResponse();
  await authController.customResetPassword(
    request({ password: "New.pass123!" }, { params: { token: "token-long-enough" } }),
    res
  );
  assert.equal(res.statusCode, 500);
});

test("user profile controller returns public fields and handles missing user data", async () => {
  const user = {
    id: "user-1",
    email: "user@example.com",
    password: "hash",
    resetPasswordToken: "secret",
    resetPasswordExpire: new Date(),
  };
  const success = createResponse();
  await userController.getUserData(request({}, { user }), success);

  assert.equal(success.statusCode, 200);
  assert.deepEqual(success.body.user, { id: "user-1", email: "user@example.com" });

  const failure = createResponse();
  await userController.getUserData(request({}, { user: null }), failure);
  assert.equal(failure.statusCode, 405);
  assert.equal(failure.body.success, false);
});
