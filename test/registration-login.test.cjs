const crypto = require("node:crypto");
const { getConfig, registerAndLoginRandomUser, registerAndLoginRandomPhoneUser, registerUserViaPublicFlow, loginUser, refreshToken, hasuraGraphqlAsUser, expectHasuraSuccess, expectHasuraError } = require("./utils/e2e-utils.cjs");

const cfg = getConfig();

function decodeJwtPayload(token) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

describe("SPA self-registration and login", () => {
  test("register with email, login by email, refresh on expired token", async () => {
    const user = await registerAndLoginRandomUser(cfg, "spa");

    const loginByEmail = await loginUser(cfg, user.email, user.password);
    expect(loginByEmail.access_token).toBeTruthy();
    const initialAccessToken = loginByEmail.access_token;

    const okQuery = await hasuraGraphqlAsUser(cfg, initialAccessToken, "query RegistrationLoginCheck { __typename }");
    expectHasuraSuccess(okQuery);
    expect(okQuery.json.data.__typename).toBe("query_root");

    // Emulate expired/invalid token case and verify API denies it.
    const badQuery = await hasuraGraphqlAsUser(cfg, `${initialAccessToken}.broken`, "query RegistrationLoginCheck { __typename }");
    expectHasuraError(badQuery, {
      codes: ["invalid-jwt", "jwt-invalid", "access-denied", "unexpected"],
      messagePattern: /jwt|token|authorization|invalid/
    });

    // Safe scheme: get a fresh access token using refresh token.
    const refreshed = await refreshToken(cfg, user.refreshToken);
    expect(refreshed.access_token).toBeTruthy();

    const recoveredQuery = await hasuraGraphqlAsUser(cfg, refreshed.access_token, "query RegistrationLoginCheck { __typename }");
    expectHasuraSuccess(recoveredQuery);
    expect(recoveredQuery.json.data.__typename).toBe("query_root");
  });

  test("refresh with invalid token is rejected", async () => {
    await expect(refreshToken(cfg, "broken-refresh-token")).rejects.toThrow(/refresh failed/i);
  });

  test("login with wrong password is rejected", async () => {
    const user = await registerAndLoginRandomUser(cfg, "wrong-pass");
    await expect(loginUser(cfg, user.email, `${user.password}-wrong`)).rejects.toThrow(/login failed/i);
  });

  test("duplicate registration with same email/username is rejected", async () => {
    const password = `Pwd-${crypto.randomUUID()}!`;
    const email = `dupe-${Date.now()}-${crypto.randomInt(1000, 9999)}@example.local`;
    await registerUserViaPublicFlow(cfg, { username: email, password, email });
    await expect(registerUserViaPublicFlow(cfg, { username: email, password, email })).rejects.toThrow(/registration failed/i);
  });

  test("access token contains required Hasura claims", async () => {
    const user = await registerAndLoginRandomUser(cfg, "claims");
    const claims = decodeJwtPayload(user.accessToken);
    expect(claims["x-hasura-user-id"]).toBeTruthy();
    expect(claims["x-hasura-default-role"]).toBe(cfg.hasuraRole);
    expect(Array.isArray(claims["x-hasura-allowed-roles"])).toBe(true);
    expect(claims["x-hasura-allowed-roles"]).toContain(cfg.hasuraRole);
  });

  test("refresh token cannot be replaced with access token", async () => {
    const user = await registerAndLoginRandomUser(cfg, "refresh-kind");
    await expect(refreshToken(cfg, user.accessToken)).rejects.toThrow(/refresh failed/i);
  });

  test("refresh token is bound to its owner identity", async () => {
    const user1 = await registerAndLoginRandomUser(cfg, "refresh-owner-1");
    const user2 = await registerAndLoginRandomUser(cfg, "refresh-owner-2");
    const refreshed = await refreshToken(cfg, user2.refreshToken);
    const refreshedClaims = decodeJwtPayload(refreshed.access_token);
    const user1Claims = decodeJwtPayload(user1.accessToken);
    const user2Claims = decodeJwtPayload(user2.accessToken);
    expect(refreshedClaims.sub).toBe(user2Claims.sub);
    expect(refreshedClaims.sub).not.toBe(user1Claims.sub);
  });

  test("refresh token reuse behavior is explicit", async () => {
    const user = await registerAndLoginRandomUser(cfg, "refresh-reuse");
    const first = await refreshToken(cfg, user.refreshToken);
    expect(first.access_token).toBeTruthy();
    try {
      const second = await refreshToken(cfg, user.refreshToken);
      expect(second.access_token).toBeTruthy();
    } catch (err) {
      expect(String(err.message).toLowerCase()).toMatch(/refresh failed|invalid_grant|invalid token/);
    }
  });
});


describe("Phone login flow", () => {
  test("register user with phone and login by phone", async () => {
    const user = await registerAndLoginRandomPhoneUser(cfg, "phone");
    expect(user.phone).toBeTruthy();

    const loginByPhone = await loginUser(cfg, user.phone, user.password);
    expect(loginByPhone.access_token).toBeTruthy();
    expect(loginByPhone.refresh_token).toBeTruthy();

    const hasuraCheck = await hasuraGraphqlAsUser(cfg, loginByPhone.access_token, "query PhoneLoginCheck { __typename }");
    expectHasuraSuccess(hasuraCheck);
    expect(hasuraCheck.json.data.__typename).toBe("query_root");
  });
});
