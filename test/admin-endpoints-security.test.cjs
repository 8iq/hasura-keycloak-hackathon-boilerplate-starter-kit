const { getConfig } = require("./utils/e2e-utils.cjs");

const cfg = getConfig();

async function parseResponseBody(response) {
  const text = await response.text();
  try {
    return { text, json: text ? JSON.parse(text) : null };
  } catch {
    return { text, json: null };
  }
}

function expectAdminDenied(response, parsed) {
  expect(response.status).not.toBe(200);
  const source = `${parsed.text} ${JSON.stringify(parsed.json || {})}`.toLowerCase();
  expect(source).toMatch(/access denied|access-denied|admin secret|admin-secret|unauthorized|forbidden|missing/);
}

describe("Hasura admin endpoint security", () => {
  test("metadata API rejects requests without admin secret", async () => {
    const response = await fetch(`${cfg.hasuraAdminUrl}/v1/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "export_metadata", args: {} })
    });
    const parsed = await parseResponseBody(response);
    expectAdminDenied(response, parsed);
  });

  test("metadata API rejects requests with invalid admin secret", async () => {
    const response = await fetch(`${cfg.hasuraAdminUrl}/v1/metadata`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hasura-Admin-Secret": "wrong-secret"
      },
      body: JSON.stringify({ type: "export_metadata", args: {} })
    });
    const parsed = await parseResponseBody(response);
    expectAdminDenied(response, parsed);
  });

  test("run_sql API rejects requests without admin secret", async () => {
    const response = await fetch(`${cfg.hasuraAdminUrl}/v2/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "run_sql", args: { source: cfg.hasuraSource, sql: "select 1;" } })
    });
    const parsed = await parseResponseBody(response);
    expectAdminDenied(response, parsed);
  });

  test("run_sql API rejects requests with invalid admin secret", async () => {
    const response = await fetch(`${cfg.hasuraAdminUrl}/v2/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hasura-Admin-Secret": "wrong-secret"
      },
      body: JSON.stringify({ type: "run_sql", args: { source: cfg.hasuraSource, sql: "select 1;" } })
    });
    const parsed = await parseResponseBody(response);
    expectAdminDenied(response, parsed);
  });
});
