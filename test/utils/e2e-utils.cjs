const crypto = require("node:crypto");
const path = require("node:path");
const dotenv = require("dotenv");

dotenv.config({ path: path.resolve(__dirname, "..", ".env"), quiet: true });
dotenv.config({ path: path.resolve(__dirname, "..", "..", ".env"), quiet: true });

function getConfig() {
  return {
    keycloakUrl: process.env.KEYCLOAK_PUBLIC_URL || "http://127.0.0.1:8082",
    keycloakRealm: process.env.KEYCLOAK_REALM || "hasura",
    keycloakClientId: process.env.KEYCLOAK_CLIENT_ID || "frontend-app",
    hasuraApiUrl: process.env.HASURA_API_URL || "http://127.0.0.1:8080",
    hasuraAdminUrl: process.env.HASURA_ADMIN_URL || "http://127.0.0.1:8081",
    hasuraAdminSecret: process.env.HASURA_GRAPHQL_ADMIN_SECRET || "dev-secret",
    frontendOrigin: process.env.KEYCLOAK_FRONTEND_ORIGIN || "http://localhost:3000",
    hasuraRole: process.env.HASURA_DEFAULT_ROLE || "user",
    hasuraSource: "default"
  };
}

function toBase64Url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkcePair() {
  const verifier = toBase64Url(crypto.randomBytes(32));
  const challenge = toBase64Url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function getSetCookieHeaders(response) {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(cookieJar, response) {
  for (const raw of getSetCookieHeaders(response)) {
    const firstPart = raw.split(";")[0];
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    cookieJar.set(firstPart.slice(0, eqIdx), firstPart.slice(eqIdx + 1));
  }
}

function cookieHeaderFromJar(cookieJar) {
  return [...cookieJar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function extractRegistrationAction(html) {
  const match = html.match(/<form[^>]*id="kc-register-form"[^>]*action="([^"]+)"/i);
  if (!match) {
    throw new Error("Cannot find registration form action");
  }
  return match[1].replaceAll("&amp;", "&");
}

async function postForm(url, data, extraHeaders = {}) {
  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...extraHeaders },
    body: new URLSearchParams(data)
  });

  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { response, text, json };
}

async function openRegistrationPageWithCookies(entryUrl) {
  const cookieJar = new Map();
  let currentUrl = entryUrl;

  for (let i = 0; i < 8; i += 1) {
    const response = await fetch(currentUrl, {
      redirect: "manual",
      headers: cookieHeaderFromJar(cookieJar) ? { Cookie: cookieHeaderFromJar(cookieJar) } : undefined
    });
    mergeCookies(cookieJar, response);

    if (response.status === 200) {
      return {
        html: await response.text(),
        cookieHeader: cookieHeaderFromJar(cookieJar)
      };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error("Redirect without location while opening registration page");
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    throw new Error(`Unexpected status while opening registration page: ${response.status}`);
  }

  throw new Error("Too many redirects in registration flow");
}

async function registerUserViaPublicFlow(cfg, { username, password, email, phone }) {
  const redirectUri = `${cfg.frontendOrigin}/auth/callback`;
  const pkce = createPkcePair();
  const registrationEntryUrl =
    `${cfg.keycloakUrl}/realms/${cfg.keycloakRealm}/protocol/openid-connect/registrations` +
    `?client_id=${encodeURIComponent(cfg.keycloakClientId)}` +
    `&response_type=code&scope=openid&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&code_challenge=${encodeURIComponent(pkce.challenge)}&code_challenge_method=S256`;

  const registerPage = await openRegistrationPageWithCookies(registrationEntryUrl);
  const registrationAction = extractRegistrationAction(registerPage.html);

  const registrationForm = {
    firstName: "E2E",
    lastName: "User",
    email,
    username,
    password,
    "password-confirm": password
  };
  if (phone) {
    // Optional custom profile attribute for projects that collect phone.
    registrationForm["user.attributes.phone"] = phone;
  }

  const registerSubmitRes = await postForm(
    new URL(registrationAction, cfg.keycloakUrl).toString(),
    registrationForm,
    { Cookie: registerPage.cookieHeader }
  );

  if (![302, 303].includes(registerSubmitRes.response.status)) {
    throw new Error(`Registration failed: status=${registerSubmitRes.response.status} body=${registerSubmitRes.text}`);
  }
}

async function loginUser(cfg, login, password) {
  const loginRes = await postForm(`${cfg.keycloakUrl}/realms/${cfg.keycloakRealm}/protocol/openid-connect/token`, {
    grant_type: "password",
    client_id: cfg.keycloakClientId,
    username: login,
    password
  });
  if (!loginRes.response.ok || !loginRes.json?.access_token) {
    throw new Error(`Login failed: ${loginRes.text}`);
  }
  return loginRes.json;
}

async function refreshToken(cfg, refreshTokenValue) {
  const refreshRes = await postForm(`${cfg.keycloakUrl}/realms/${cfg.keycloakRealm}/protocol/openid-connect/token`, {
    grant_type: "refresh_token",
    client_id: cfg.keycloakClientId,
    refresh_token: refreshTokenValue
  });
  if (!refreshRes.response.ok || !refreshRes.json?.access_token) {
    throw new Error(`Refresh failed: ${refreshRes.text}`);
  }
  return refreshRes.json;
}

async function registerAndLoginRandomUser(cfg, prefix) {
  const password = `Pwd-${crypto.randomUUID()}!`;
  const email = `${prefix}-${Date.now()}-${crypto.randomInt(1000, 9999)}@example.local`;
  const username = email;
  await registerUserViaPublicFlow(cfg, { username, password, email });
  const login = await loginUser(cfg, username, password);
  return { username, email, password, accessToken: login.access_token, refreshToken: login.refresh_token };
}

async function registerAndLoginRandomPhoneUser(cfg, prefix) {
  const phone = `79${crypto.randomInt(100000000, 999999999)}`;
  const password = `Pwd-${crypto.randomUUID()}!`;
  const email = `${prefix}-${Date.now()}-${crypto.randomInt(1000, 9999)}@example.local`;
  const username = phone;
  await registerUserViaPublicFlow(cfg, { username, password, email, phone });
  const login = await loginUser(cfg, username, password);
  return { username, phone, email, password, accessToken: login.access_token, refreshToken: login.refresh_token };
}

async function hasuraGraphqlAsUser(cfg, accessToken, query, variables = {}) {
  const response = await fetch(`${cfg.hasuraApiUrl}/v1/graphql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
    },
    body: JSON.stringify({ query, variables })
  });
  const json = await response.json();
  return { response, json };
}

function expectHasuraSuccess(result, options = {}) {
  const { operationName } = options;
  expect(result).toBeTruthy();
  expect(result.response).toBeTruthy();
  expect(result.response.status).toBe(200);
  expect(result.json).toBeTruthy();
  expect(result.json.errors).toBeUndefined();
  expect(result.json.data).toBeTruthy();
  if (operationName) {
    expect(result.json.data).toHaveProperty(operationName);
    expect(result.json.data[operationName]).not.toBeNull();
  }
}

function expectHasuraError(result, options = {}) {
  const { codes, messagePattern, requireNoData = true } = options;
  expect(result).toBeTruthy();
  expect(result.response).toBeTruthy();
  expect(result.response.status).toBe(200);
  expect(result.json).toBeTruthy();
  expect(Array.isArray(result.json.errors)).toBe(true);
  expect(result.json.errors.length).toBeGreaterThan(0);

  const err = result.json.errors[0] || {};
  if (codes) {
    const expectedCodes = Array.isArray(codes) ? codes : [codes];
    const actualCode = String(err.extensions?.code || "").toLowerCase();
    expect(expectedCodes.map((x) => String(x).toLowerCase())).toContain(actualCode);
  }
  if (messagePattern) {
    expect(String(err.message || "").toLowerCase()).toMatch(messagePattern);
  }
  if (requireNoData) {
    expect([undefined, null]).toContain(result.json.data);
  }
}

async function hasuraAdminMetadata(cfg, type, args) {
  const response = await fetch(`${cfg.hasuraAdminUrl}/v1/metadata`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hasura-Admin-Secret": cfg.hasuraAdminSecret
    },
    body: JSON.stringify({ type, args })
  });
  const json = await response.json();
  if (!response.ok || json.error) {
    throw new Error(`Metadata API failed: ${type} => ${JSON.stringify(json)}`);
  }
  return json;
}

async function hasuraAdminRunSql(cfg, sql) {
  const response = await fetch(`${cfg.hasuraAdminUrl}/v2/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hasura-Admin-Secret": cfg.hasuraAdminSecret
    },
    body: JSON.stringify({
      type: "run_sql",
      args: {
        source: cfg.hasuraSource,
        sql
      }
    })
  });
  const json = await response.json();
  if (!response.ok || json.error) {
    throw new Error(`run_sql failed: ${JSON.stringify(json)}`);
  }
  return json;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForUserMutationField(cfg, accessToken, fieldName) {
  const introspectionQuery = `
    query MutationRootFields {
      __type(name: "mutation_root") {
        fields {
          name
        }
      }
    }
  `;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const res = await hasuraGraphqlAsUser(cfg, accessToken, introspectionQuery);
    const fields = res.json?.data?.__type?.fields || [];
    if (fields.some((field) => field.name === fieldName)) {
      return;
    }
    await sleep(500);
  }

  throw new Error(`Mutation field is not available for user role: ${fieldName}`);
}

async function waitForUserQueryField(cfg, accessToken, fieldName) {
  const introspectionQuery = `
    query QueryRootFields {
      __type(name: "query_root") {
        fields {
          name
        }
      }
    }
  `;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const res = await hasuraGraphqlAsUser(cfg, accessToken, introspectionQuery);
    const fields = res.json?.data?.__type?.fields || [];
    if (fields.some((field) => field.name === fieldName)) {
      return;
    }
    await sleep(500);
  }

  throw new Error(`Query field is not available for user role: ${fieldName}`);
}

module.exports = {
  getConfig,
  postForm,
  loginUser,
  refreshToken,
  registerUserViaPublicFlow,
  registerAndLoginRandomUser,
  registerAndLoginRandomPhoneUser,
  hasuraGraphqlAsUser,
  expectHasuraSuccess,
  expectHasuraError,
  hasuraAdminMetadata,
  hasuraAdminRunSql,
  waitForUserMutationField,
  waitForUserQueryField
};
