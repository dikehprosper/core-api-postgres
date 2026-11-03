const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const passport = require("../src/config/passport.config");
const { Op } = require("sequelize");
const authRoutes = require("../src/routes/auth.route");
const userRoutes = require("../src/routes/user.route");
const { authenticateUser } = require("../src/middlewares/access.middleware");
const { error } = require("../src/utils/handlers");
const authService = require("../src/service/auth.service");
const UserRepo = require("../src/repositories/User.repository");
const { createLogger, setEnv, withHttpServer } = require("./helpers");

test("HTTP auth lifecycle covers signup, login, profile, reset request and password reset", async (t) => {
  setEnv(t, {
    ACCESS_TOKEN_PRIVATE_KEY: "api-integration-test-secret",
    ACCESS_TOKEN_EXPIRATION: "1h",
    ACCESS_TOKEN_ALGORITHM: "HS256",
    FEATURE_CUSTOM_LOGIN: "true",
    FEATURE_CUSTOM_SIGNUP: "true",
    FEATURE_GOOGLE_AUTH: "true",
    FEATURE_GET_USER: "true",
    FEATURE_FORGOT_PASSWORD: "true",
    FEATURE_RESET_PASSWORD: "true",
    FRONTEND_DOMAIN: "https://frontend.example.test",
  });

  const users = [];
  let resetMail;
  const matches = (user, where) => Object.entries(where).every(([key, value]) => {
    if (key === "resetPasswordExpire" && value && value[Op.gt]) {
      return user[key] instanceof Date && user[key] > value[Op.gt];
    }
    return user[key] === value;
  });

  t.mock.method(UserRepo, "find", async (where = {}) => users.find((user) => matches(user, where)) || null);
  t.mock.method(UserRepo, "findOne", async (where = {}) => users.find((user) => matches(user, where)) || null);
  t.mock.method(UserRepo, "create", async (details) => {
    const user = { id: `user-${users.length + 1}`, ...details };
    users.push(user);
    return user;
  });
  t.mock.method(UserRepo, "updateById", async (id, updates) => {
    const user = users.find(({ id: userId }) => userId === id);
    if (!user) return null;
    Object.assign(user, updates);
    return user;
  });
  t.mock.method(authService, "sendMailToUser", async (mail) => {
    resetMail = mail;
  });
  t.mock.method(console, "log", () => {});

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.log = createLogger().logger;
    next();
  });
  app.use(passport.initialize());
  app.use("/api/auth", authRoutes);
  app.use(authenticateUser);
  app.use("/api/users", userRoutes);
  app.use(error);

  await withHttpServer(app, async (baseUrl) => {
    const signup = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "person@example.com",
        password: "Strong.pass123!",
        name: "Test Person",
      }),
    });
    assert.equal(signup.status, 201);
    const signupBody = await signup.json();
    assert.equal(signupBody.success, true);

    const invalidLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "person@example.com", password: "Wrong.pass123!" }),
    });
    assert.equal(invalidLogin.status, 405);

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "person@example.com", password: "Strong.pass123!" }),
    });
    assert.equal(login.status, 200);
    const { accessToken } = await login.json();

    const profile = await fetch(`${baseUrl}/api/users`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(profile.status, 200);
    const profileBody = await profile.json();
    assert.equal(profileBody.user.email, "person@example.com");
    assert.equal("password" in profileBody.user, false);

    const forgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "person@example.com" }),
    });
    assert.equal(forgot.status, 200);
    assert.ok(resetMail);
    const resetToken = resetMail.templateData.resetUrl.split("/").at(-1);

    const reset = await fetch(`${baseUrl}/api/auth/reset/${resetToken}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        password: "Changed.pass456!",
        confirmPassword: "Changed.pass456!",
      }),
    });
    assert.equal(reset.status, 200);

    const updatedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "person@example.com", password: "Changed.pass456!" }),
    });
    assert.equal(updatedLogin.status, 200);
  });
});
