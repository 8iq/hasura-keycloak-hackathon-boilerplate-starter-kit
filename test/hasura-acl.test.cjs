const crypto = require("node:crypto");
const {
  getConfig,
  registerAndLoginRandomUser,
  hasuraGraphqlAsUser,
  expectHasuraSuccess,
  expectHasuraError,
  hasuraAdminMetadata,
  hasuraAdminRunSql,
  waitForUserMutationField
} = require("./utils/e2e-utils.cjs");

const cfg = getConfig();

async function createAndTrackTable(tableName) {
  await hasuraAdminRunSql(
    cfg,
    `
    CREATE TABLE public.${tableName} (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id text NOT NULL,
      body text NOT NULL
    );
  `
  );

  await hasuraAdminMetadata(cfg, "pg_track_table", {
    source: cfg.hasuraSource,
    table: { schema: "public", name: tableName }
  });
}

async function createTablePermissions(tableName) {
  await hasuraAdminMetadata(cfg, "pg_create_insert_permission", {
    source: cfg.hasuraSource,
    table: { schema: "public", name: tableName },
    role: cfg.hasuraRole,
    permission: {
      columns: ["body"],
      check: { owner_id: { _eq: "X-Hasura-User-Id" } },
      set: { owner_id: "X-Hasura-User-Id" }
    }
  });

  await hasuraAdminMetadata(cfg, "pg_create_select_permission", {
    source: cfg.hasuraSource,
    table: { schema: "public", name: tableName },
    role: cfg.hasuraRole,
    permission: {
      columns: ["id", "owner_id", "body"],
      filter: { owner_id: { _eq: "X-Hasura-User-Id" } }
    }
  });
}

async function dropTableAndMetadata(tableName) {
  try {
    await hasuraAdminMetadata(cfg, "pg_drop_select_permission", {
      source: cfg.hasuraSource,
      table: { schema: "public", name: tableName },
      role: cfg.hasuraRole
    });
  } catch (_) {}

  try {
    await hasuraAdminMetadata(cfg, "pg_drop_insert_permission", {
      source: cfg.hasuraSource,
      table: { schema: "public", name: tableName },
      role: cfg.hasuraRole
    });
  } catch (_) {}

  try {
    await hasuraAdminMetadata(cfg, "pg_untrack_table", {
      source: cfg.hasuraSource,
      table: { schema: "public", name: tableName },
      cascade: true
    });
  } catch (_) {}

  await hasuraAdminRunSql(cfg, `DROP TABLE IF EXISTS public.${tableName};`);
}

async function tableExists(tableName) {
  const sqlResult = await hasuraAdminRunSql(
    cfg,
    `
    SELECT to_regclass('public.${tableName}') IS NOT NULL AS exists;
  `
  );
  const value = sqlResult.result?.[1]?.[0];
  return value === "t" || value === true;
}

describe("Hasura row-level permissions", () => {
  test("each user can read only own rows in test table", async () => {
    const tableName = `e2e_acl_${Date.now()}_${crypto.randomInt(1000, 9999)}`;

    await createAndTrackTable(tableName);
    await createTablePermissions(tableName);

    try {
      const user1 = await registerAndLoginRandomUser(cfg, "acl-u1");
      const user2 = await registerAndLoginRandomUser(cfg, "acl-u2");
      await waitForUserMutationField(cfg, user1.accessToken, `insert_${tableName}_one`);

      const insertMutation = `
        mutation InsertRow($body: String!) {
          insert_${tableName}_one(object: { body: $body }) {
            id
            owner_id
            body
          }
        }
      `;

      const insert1 = await hasuraGraphqlAsUser(cfg, user1.accessToken, insertMutation, { body: "row-of-user-1" });
      expectHasuraSuccess(insert1, { operationName: `insert_${tableName}_one` });
      expect(insert1.json.data[`insert_${tableName}_one`].body).toBe("row-of-user-1");

      const insert2 = await hasuraGraphqlAsUser(cfg, user2.accessToken, insertMutation, { body: "row-of-user-2" });
      expectHasuraSuccess(insert2, { operationName: `insert_${tableName}_one` });
      expect(insert2.json.data[`insert_${tableName}_one`].body).toBe("row-of-user-2");
      const user2OwnerId = insert2.json.data[`insert_${tableName}_one`].owner_id;

      const spoofInsertMutation = `
        mutation SpoofOwner($body: String!, $spoofOwnerId: String!) {
          insert_${tableName}_one(object: { body: $body, owner_id: $spoofOwnerId }) {
            id
            owner_id
            body
          }
        }
      `;

      const spoofInsert = await hasuraGraphqlAsUser(cfg, user1.accessToken, spoofInsertMutation, {
        body: "spoofed-by-user-1",
        spoofOwnerId: user2OwnerId
      });
      expectHasuraError(spoofInsert, { codes: ["validation-failed", "permission-error", "unexpected"], messagePattern: /owner_id|field|permission|validation/ });

      const selectQuery = `
        query SelectOwnRows {
          ${tableName}(order_by: { body: asc }) {
            owner_id
            body
          }
        }
      `;

      const select1 = await hasuraGraphqlAsUser(cfg, user1.accessToken, selectQuery);
      expectHasuraSuccess(select1, { operationName: tableName });
      expect(select1.json.data[tableName]).toHaveLength(1);
      expect(select1.json.data[tableName][0].body).toBe("row-of-user-1");

      const select2 = await hasuraGraphqlAsUser(cfg, user2.accessToken, selectQuery);
      expectHasuraSuccess(select2, { operationName: tableName });
      expect(select2.json.data[tableName]).toHaveLength(1);
      expect(select2.json.data[tableName][0].body).toBe("row-of-user-2");
      expect(select2.json.data[tableName][0].body).not.toBe("spoofed-by-user-1");
    } finally {
      await dropTableAndMetadata(tableName);
    }

    const existsAfterCleanup = await tableExists(tableName);
    expect(existsAfterCleanup).toBe(false);
  });
});
