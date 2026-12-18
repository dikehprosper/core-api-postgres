const assert = require("node:assert/strict");
const test = require("node:test");
const jwt = require("jsonwebtoken");
const authMiddleware = require("../src/middlewares/authMiddleware");
const accessMiddleware = require("../src/middlewares/access.middleware").authenticateUser;
const flags = require("../src/middlewares/flags.middleware");
const validation = require("../src/middlewares/validate.middleware");
const verification = require("../src/middlewares/verification.middleware");
const UserRepo = require("../src/repositories/User.repository");
const { OAuth2Client } = require("google-auth-library");
const { createLogger, createResponse, setEnv } = require("./helpers");

const validPassword = "Valid.pass123!";

function request(body = {}) {
  const { logger } = createLogger();
  return { body, params: {}, headers: {}, log: logger };
}

test("feature flags pass unless their setting is explicitly false", (t) => {
  const flagNames = {
    signUpFlag: "FEATURE_CUSTOM_SIGNUP",
    loginFlag: "FEATURE_CUSTOM_LOGIN",
    googleAuthFlag: "FEATURE_GOOGLE_AUTH",
    getUserFlag: "FEATURE_GET_USER",
    forgotPasswordFlag: "FEATURE_FORGOT_PASSWORD",
    resetPasswordFlag: "FEATURE_RESET_PASSWORD",
  };

  for (const [functionName, envName] of Object.entries(flagNames)) {
    const middleware = flags[functionName];
    const res = createResponse();
    let nextCalls = 0;
    setEnv(t, { [envName]: "false" });
    middleware({}, res, () => nextCalls++);
    assert.equal(res.statusCode, 503, functionName);
    assert.equal(nextCalls, 0, functionName);

    process.env[envName] = "true";
    middleware({}, createResponse(), () => nextCalls++);
    assert.equal(nextCalls, 1, functionName);
  }
});

test("login validation accepts valid input and rejects invalid input", () => {
  const req = request({ email: "user@example.com", password: validPassword });
  const res = createResponse();
  let nextCalled = false;
  validation.validateLoginData(req, res, () => (nextCalled = true));

  assert.equal(nextCalled, true);
  assert.equal(req.body.email, "user@example.com");

  const invalidRes = createResponse();
  validation.validateLoginData(request({ email: "bad", password: "x" }), invalidRes, () => assert.fail());
  assert.equal(invalidRes.statusCode, 400);
});

test("signup validation accepts valid data and rejects missing fields", () => {
  const req = request({ email: "user@example.com", password: validPassword, name: "Ada" });
  let nextCalled = false;
  validation.validateSignUpData(req, createResponse(), () => (nextCalled = true));
  assert.equal(nextCalled, true);
  assert.equal(req.body.name, "Ada");

  const res = createResponse();
  validation.validateSignUpData(request({ email: "bad" }), res, () => assert.fail());
  assert.equal(res.statusCode, 400);
});

test("Google callback validation retains only the validated authorization code", () => {
  const req = request({ googleAuthcode: "valid-google-code", ignored: true });
  let nextCalled = false;
  validation.validateGoogleLoginCallbackData(req, createResponse(), () => (nextCalled = true));
  assert.deepEqual(req.body, { googleAuthcode: "valid-google-code" });
  assert.equal(nextCalled, true);

  const res = createResponse();
  validation.validateGoogleLoginCallbackData(request({}), res, () => assert.fail());
  assert.equal(res.statusCode, 400);
});

test("email, password, match and token validators handle valid and invalid values", () => {
  const goodEmail = request({ email: "person@example.com" });
  validation.validateEmailSyntax(goodEmail, createResponse(), () => {});
  assert.equal(goodEmail.body.email, "person@example.com");

  const badEmail = createResponse();
  validation.validateEmailSyntax(request({ email: "bad" }), badEmail, () => assert.fail());
  assert.equal(badEmail.statusCode, 400);

  const goodPassword = request({ password: validPassword });
  validation.validatePasswordSyntax(goodPassword, createResponse(), () => {});
  assert.equal(goodPassword.body.password, validPassword);

  const badPassword = createResponse();
  validation.validatePasswordSyntax(request({ password: "weak" }), badPassword, () => assert.fail());
  assert.equal(badPassword.statusCode, 400);

  let matched = false;
  validation.validateIfPasswordMatches(
    request({ password: "same", confirmPassword: "same" }),
    createResponse(),
    () => (matched = true)
  );
  assert.equal(matched, true);

  const mismatch = createResponse();
  validation.validateIfPasswordMatches(
    request({ password: "one", confirmPassword: "two" }),
    mismatch,
    () => assert.fail()
  );
  assert.equal(mismatch.statusCode, 400);

  const goodToken = { params: { token: "1234567890" }, log: createLogger().logger };
  validation.validateTokenSyntax(goodToken, createResponse(), () => {});
  assert.equal(goodToken.params.token, "1234567890");

  const badToken = createResponse();
  validation.validateTokenSyntax(
    { params: { token: "short" }, log: createLogger().logger },
    badToken,
    () => assert.fail()
  );
  assert.equal(badToken.statusCode, 400);
});

test("validation middleware converts malformed request objects into server errors", () => {
  const bodyValidators = [
    validation.validateLoginData,
    validation.validateSignUpData,
    validation.validateGoogleLoginCallbackData,
    validation.validateEmailSyntax,
    validation.validatePasswordSyntax,
    validation.validateIfPasswordMatches,
  ];

  for (const middleware of bodyValidators) {
    const res = createResponse();
    middleware({ body: null, log: createLogger().logger }, res, () => assert.fail());
    assert.equal(res.statusCode, 500, middleware.name);
  }

  const res = createResponse();
  validation.validateTokenSyntax({ params: null, log: createLogger().logger }, res, () => assert.fail());
  assert.equal(res.statusCode, 500);
});

test("JWT middleware rejects missing and invalid tokens and accepts valid tokens", (t) => {
  setEnv(t, { JWT_SECRET: "middleware-test-secret" });

  const missing = createResponse();
  authMiddleware({ headers: {} }, missing, () => assert.fail());
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body.message, "No token, not authorized");

  const invalid = createResponse();
  authMiddleware({ headers: { authorization: "Bearer bad" } }, invalid, () => assert.fail());
  assert.equal(invalid.statusCode, 401);

  const token = jwt.sign({ id: "user-1" }, process.env.JWT_SECRET);
  const req = { headers: { authorization: `Bearer ${token}` } };
  let nextCalled = false;
  authMiddleware(req, createResponse(), () => (nextCalled = true));
  assert.equal(req.user.id, "user-1");
  assert.equal(nextCalled, true);
});

test("access middleware rejects missing and invalid bearer tokens", async (t) => {
  setEnv(t, {
    ACCESS_TOKEN_PRIVATE_KEY: "access-test-secret",
    ACCESS_TOKEN_ALGORITHM: "HS256",
  });

  const missing = createResponse();
  await accessMiddleware({ headers: {}, log: createLogger().logger }, missing, () => assert.fail());
  assert.equal(missing.statusCode, 401);

  const invalid = createResponse();
  await accessMiddleware(
    { headers: { authorization: "Bearer invalid" }, log: createLogger().logger },
    invalid,
    () => assert.fail()
  );
  assert.equal(invalid.statusCode, 401);
});

test("access middleware loads the token user and calls next", async (t) => {
  const secret = "access-test-secret";
  setEnv(t, { ACCESS_TOKEN_PRIVATE_KEY: secret, ACCESS_TOKEN_ALGORITHM: "HS256" });
  const user = { id: "user-1", email: "user@example.com" };
  t.mock.method(UserRepo, "find", async () => user);
  const token = jwt.sign({ id: user.id }, secret, { algorithm: "HS256" });
  const req = {
    headers: { authorization: `Bearer ${token}` },
    log: createLogger().logger,
  };
  let nextCalled = false;
  await accessMiddleware(req, createResponse(), () => (nextCalled = true));

  assert.equal(req.user, user);
  assert.equal(nextCalled, true);
});

test("access middleware rejects a valid token for a missing user", async (t) => {
  const secret = "access-test-secret";
  setEnv(t, { ACCESS_TOKEN_PRIVATE_KEY: secret, ACCESS_TOKEN_ALGORITHM: "HS256" });
  const token = jwt.sign({ id: "missing" }, secret, { algorithm: "HS256" });
  t.mock.method(UserRepo, "find", async () => null);
  const notFound = createResponse();
  await accessMiddleware(
    { headers: { authorization: `Bearer ${token}` }, log: createLogger().logger },
    notFound,
    () => assert.fail()
  );
  assert.equal(notFound.statusCode, 401);

});

test("access middleware returns a server error when the repository fails", async (t) => {
  const secret = "access-test-secret";
  setEnv(t, { ACCESS_TOKEN_PRIVATE_KEY: secret, ACCESS_TOKEN_ALGORITHM: "HS256" });
  const token = jwt.sign({ id: "missing" }, secret, { algorithm: "HS256" });
  t.mock.method(UserRepo, "find", async () => {
    throw new Error("database failure");
  });
  const failure = createResponse();
  await accessMiddleware(
    { headers: { authorization: `Bearer ${token}` }, log: createLogger().logger },
    failure,
    () => assert.fail()
  );
  assert.equal(failure.statusCode, 500);
});

test("email verification attaches the user or returns not found", async (t) => {
  const user = { id: "user-1" };
  let lookupResult = user;
  t.mock.method(UserRepo, "find", async () => lookupResult);
  const req = request({ email: "user@example.com" });
  let nextCalled = false;
  await verification.verifyUserWithEmail(req, createResponse(), () => (nextCalled = true));
  assert.equal(req.user, user);
  assert.equal(nextCalled, true);

  lookupResult = null;
  const res = createResponse();
  await verification.verifyUserWithEmail(request({ email: "none@example.com" }), res, () => assert.fail());
  assert.equal(res.statusCode, 405);
});

test("email verification returns a server error when repository access fails", async (t) => {
  t.mock.method(UserRepo, "find", async () => {
    throw new Error("database failure");
  });
  const res = createResponse();
  await verification.verifyUserWithEmail(request({ email: "user@example.com" }), res, () => assert.fail());
  assert.equal(res.statusCode, 500);
});

test("Google verification rejects missing ID tokens and empty payloads", async (t) => {
  setEnv(t, { GOOGLE_CLIENT_ID: "google-client-id", GOOGLE_CLIENT_SECRET: "google-secret" });
  let tokens = {};
  let payload = null;
  t.mock.method(OAuth2Client.prototype, "getToken", async () => ({ tokens }));
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({ getPayload: () => payload }));
  let res = createResponse();
  await verification.verifyGoogleAuthCode(request({ googleAuthcode: "code" }), res, () => assert.fail());
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, "Failed to retrieve Google ID token");

  tokens = { id_token: "id-token" };
  res = createResponse();
  await verification.verifyGoogleAuthCode(request({ googleAuthcode: "code" }), res, () => assert.fail());
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, "Invalid Google token payload");
});

test("Google verification reports missing OAuth credentials", async (t) => {
  setEnv(t, { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
  const res = createResponse();

  await verification.verifyGoogleAuthCode(request({ googleAuthcode: "code" }), res, () => assert.fail());

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.message, "Google authentication is not configured");
});

test("Google verification replaces the request body and handles client errors", async (t) => {
  setEnv(t, { GOOGLE_CLIENT_ID: "google-client-id", GOOGLE_CLIENT_SECRET: "google-secret" });
  const payload = { email: "user@example.com", sub: "google-id" };
  let shouldFail = false;
  t.mock.method(OAuth2Client.prototype, "getToken", async () => {
    if (shouldFail) throw new Error("Google unavailable");
    return { tokens: { id_token: "id-token" } };
  });
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({ getPayload: () => payload }));
  const req = request({ googleAuthcode: "code" });
  let nextCalled = false;
  await verification.verifyGoogleAuthCode(req, createResponse(), () => (nextCalled = true));
  assert.equal(req.body, payload);
  assert.equal(nextCalled, true);

  shouldFail = true;
  const res = createResponse();
  await verification.verifyGoogleAuthCode(request({ googleAuthcode: "code" }), res, () => assert.fail());
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.message, "Google authentication failed");
});
