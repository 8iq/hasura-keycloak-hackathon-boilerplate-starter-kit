const crypto = require("node:crypto");
const { getConfig, registerAndLoginRandomUser, hasuraGraphqlAsUser, expectHasuraSuccess, expectHasuraError, hasuraAdminMetadata, hasuraAdminRunSql, waitForUserQueryField, waitForUserMutationField } = require("./utils/e2e-utils.cjs");

const cfg = getConfig();
const ctx = {
  aliceNewTicketTitle: `Leaking pipe ${Date.now()}`,
};

function sub(token) { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).sub; }
function names(rows) { return rows.map((r) => r.name).sort(); }
function titles(rows) { return rows.map((r) => r.title).sort(); }

async function adminGql(query, variables = {}) {
  const response = await fetch(`${cfg.hasuraAdminUrl}/v1/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hasura-Admin-Secret": cfg.hasuraAdminSecret },
    body: JSON.stringify({ query, variables })
  });
  const json = await response.json();
  return { response, json };
}

async function setup() {
  const s = `${Date.now()}_${crypto.randomInt(1000, 9999)}`;
  ctx.t = { users: `e2e_ts_users_${s}`, orgs: `e2e_ts_orgs_${s}`, members: `e2e_ts_members_${s}`, props: `e2e_ts_props_${s}`, tickets: `e2e_ts_tickets_${s}` };
  ctx.id = { orgA: crypto.randomUUID(), orgB: crypto.randomUUID(), orgC: crypto.randomUUID(), pA1: crypto.randomUUID(), pA2: crypto.randomUUID(), pB1: crypto.randomUUID(), pC1: crypto.randomUUID(), tA1: crypto.randomUUID(), tA2: crypto.randomUUID(), tB1: crypto.randomUUID(), tC1: crypto.randomUUID() };
  ctx.alice = await registerAndLoginRandomUser(cfg, "alice");
  ctx.bob = await registerAndLoginRandomUser(cfg, "bob");
  ctx.charlie = await registerAndLoginRandomUser(cfg, "charlie");
  ctx.mallory = await registerAndLoginRandomUser(cfg, "mallory");
  ctx.mike = await registerAndLoginRandomUser(cfg, "mike");
  ctx.sub = { alice: sub(ctx.alice.accessToken), bob: sub(ctx.bob.accessToken), charlie: sub(ctx.charlie.accessToken), mallory: sub(ctx.mallory.accessToken), mike: sub(ctx.mike.accessToken) };

  await hasuraAdminRunSql(cfg, `
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE public.${ctx.t.users}(id text PRIMARY KEY,email text UNIQUE NOT NULL,name text);
    CREATE TABLE public.${ctx.t.orgs}(id uuid PRIMARY KEY,name text UNIQUE NOT NULL);
    CREATE TABLE public.${ctx.t.members}(organization_id uuid REFERENCES public.${ctx.t.orgs}(id) ON DELETE CASCADE,user_id text REFERENCES public.${ctx.t.users}(id) ON DELETE CASCADE,role text NOT NULL CHECK (role IN ('employee','manager','owner')),PRIMARY KEY(organization_id,user_id));
    CREATE TABLE public.${ctx.t.props}(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.${ctx.t.orgs}(id) ON DELETE CASCADE,name text NOT NULL,address text,UNIQUE(id,organization_id));
    CREATE TABLE public.${ctx.t.tickets}(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.${ctx.t.orgs}(id) ON DELETE CASCADE,property_id uuid NULL REFERENCES public.${ctx.t.props}(id) ON DELETE SET NULL,created_by_user_id text NOT NULL REFERENCES public.${ctx.t.users}(id),title text NOT NULL,description text,status text NOT NULL DEFAULT 'open');
    CREATE FUNCTION public.${ctx.t.tickets}_check_property_org() RETURNS trigger AS $$
    DECLARE prop_org uuid;
    BEGIN
      IF NEW.property_id IS NULL THEN
        RETURN NEW;
      END IF;
      SELECT organization_id INTO prop_org FROM public.${ctx.t.props} WHERE id = NEW.property_id;
      IF prop_org IS NULL OR prop_org <> NEW.organization_id THEN
        RAISE EXCEPTION 'property must belong to the same organization';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER ${ctx.t.tickets}_check_property_org_trigger
      BEFORE INSERT OR UPDATE OF property_id, organization_id
      ON public.${ctx.t.tickets}
      FOR EACH ROW
      EXECUTE FUNCTION public.${ctx.t.tickets}_check_property_org();
  `);
  for (const name of [ctx.t.users, ctx.t.orgs, ctx.t.members, ctx.t.props, ctx.t.tickets]) await hasuraAdminMetadata(cfg, "pg_track_table", { source: cfg.hasuraSource, table: { schema: "public", name } });
  await hasuraAdminMetadata(cfg, "pg_create_array_relationship", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.orgs }, name: "employees", using: { foreign_key_constraint_on: { table: { schema: "public", name: ctx.t.members }, column: "organization_id" } } });
  await hasuraAdminMetadata(cfg, "pg_create_object_relationship", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.members }, name: "organization", using: { foreign_key_constraint_on: "organization_id" } });
  await hasuraAdminMetadata(cfg, "pg_create_object_relationship", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.props }, name: "organization", using: { foreign_key_constraint_on: "organization_id" } });
  await hasuraAdminMetadata(cfg, "pg_create_object_relationship", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.tickets }, name: "organization", using: { foreign_key_constraint_on: "organization_id" } });

  const role = cfg.hasuraRole;
  await hasuraAdminMetadata(cfg, "pg_create_select_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.orgs }, role, permission: { columns: ["id", "name"], filter: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_select_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.members }, role, permission: { columns: ["organization_id", "user_id", "role"], filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_select_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.props }, role, permission: { columns: ["id", "organization_id", "name", "address"], filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_insert_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.props }, role, permission: { columns: ["organization_id", "name", "address"], check: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_update_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.props }, role, permission: { columns: ["name", "address"], filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } }, check: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_delete_permission", {
    source: cfg.hasuraSource,
    table: { schema: "public", name: ctx.t.props },
    role,
    permission: {
      filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" }, role: { _eq: "owner" } } } }
    }
  });
  await hasuraAdminMetadata(cfg, "pg_create_select_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.tickets }, role, permission: { columns: ["id", "organization_id", "property_id", "created_by_user_id", "title", "description", "status"], filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_insert_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.tickets }, role, permission: { columns: ["organization_id", "property_id", "title", "description", "status"], check: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } }, set: { created_by_user_id: "X-Hasura-User-Id" } } });
  await hasuraAdminMetadata(cfg, "pg_create_update_permission", { source: cfg.hasuraSource, table: { schema: "public", name: ctx.t.tickets }, role, permission: { columns: ["title", "description", "status", "property_id"], filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } }, check: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" } } } } } });
  await hasuraAdminMetadata(cfg, "pg_create_delete_permission", {
    source: cfg.hasuraSource,
    table: { schema: "public", name: ctx.t.tickets },
    role,
    permission: {
      filter: { organization: { employees: { user_id: { _eq: "X-Hasura-User-Id" }, role: { _eq: "owner" } } } }
    }
  });

  await hasuraAdminRunSql(cfg, `
    INSERT INTO public.${ctx.t.users}(id,email,name) VALUES 
      ('${ctx.sub.alice}','${ctx.alice.email}','Alice'),
      ('${ctx.sub.bob}','${ctx.bob.email}','Bob'),
      ('${ctx.sub.charlie}','${ctx.charlie.email}','Charlie'),
      ('${ctx.sub.mallory}','${ctx.mallory.email}','Mallory'),
      ('${ctx.sub.mike}','${ctx.mike.email}','Mike');
    INSERT INTO public.${ctx.t.orgs}(id,name) VALUES 
      ('${ctx.id.orgA}','org_a'),
      ('${ctx.id.orgB}','org_b'),
      ('${ctx.id.orgC}','org_c');
    INSERT INTO public.${ctx.t.members}(organization_id,user_id,role) VALUES 
      ('${ctx.id.orgA}','${ctx.sub.alice}','employee'),
      ('${ctx.id.orgA}','${ctx.sub.bob}','employee'),
      ('${ctx.id.orgA}','${ctx.sub.mike}','manager'),
      ('${ctx.id.orgB}','${ctx.sub.bob}','owner');
    INSERT INTO public.${ctx.t.props}(id,organization_id,name,address) VALUES 
      ('${ctx.id.pA1}','${ctx.id.orgA}','property_a1','A1'),
      ('${ctx.id.pA2}','${ctx.id.orgA}','property_a2','A2'),
      ('${ctx.id.pB1}','${ctx.id.orgB}','property_b1','B1'),
      ('${ctx.id.pC1}','${ctx.id.orgC}','property_c1','C1');
    INSERT INTO public.${ctx.t.tickets}(id,organization_id,property_id,created_by_user_id,title,description,status) VALUES 
      ('${ctx.id.tA1}','${ctx.id.orgA}','${ctx.id.pA1}','${ctx.sub.alice}','ticket_a1','A1','open'),
      ('${ctx.id.tA2}','${ctx.id.orgA}','${ctx.id.pA2}','${ctx.sub.bob}','ticket_a2','A2','open'),
      ('${ctx.id.tB1}','${ctx.id.orgB}','${ctx.id.pB1}','${ctx.sub.bob}','ticket_b1','B1','open'),
      ('${ctx.id.tC1}','${ctx.id.orgC}','${ctx.id.pC1}','${ctx.sub.alice}','ticket_c1','C1','open');
  `);

  await waitForUserQueryField(cfg, ctx.alice.accessToken, ctx.t.orgs);
  await waitForUserMutationField(cfg, ctx.alice.accessToken, `insert_${ctx.t.tickets}_one`);
  await waitForUserMutationField(cfg, ctx.alice.accessToken, `delete_${ctx.t.tickets}`);
  await waitForUserMutationField(cfg, ctx.alice.accessToken, `delete_${ctx.t.props}`);
}

async function teardown() {
  for (const name of [ctx.t.tickets, ctx.t.props, ctx.t.members, ctx.t.orgs, ctx.t.users]) {
    try { await hasuraAdminMetadata(cfg, "pg_untrack_table", { source: cfg.hasuraSource, table: { schema: "public", name }, cascade: true }); } catch (_) {}
  }
  await hasuraAdminRunSql(cfg, `DROP TABLE IF EXISTS public.${ctx.t.tickets} CASCADE; DROP TABLE IF EXISTS public.${ctx.t.props} CASCADE; DROP TABLE IF EXISTS public.${ctx.t.members} CASCADE; DROP TABLE IF EXISTS public.${ctx.t.orgs} CASCADE; DROP TABLE IF EXISTS public.${ctx.t.users} CASCADE;`);
}

describe("Ticket system authz scenarios from plan", () => {
  beforeAll(async () => setup());
  afterAll(async () => teardown());

  test("Alice sees only organizations where she is a member", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `query { ${ctx.t.orgs}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.orgs });
    expect(names(res.json.data[ctx.t.orgs])).toEqual(["org_a"]);
  });
  test("Bob sees organizations across all his memberships", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `query { ${ctx.t.orgs}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.orgs });
    expect(names(res.json.data[ctx.t.orgs])).toEqual(["org_a", "org_b"]);
  });
  test("User without memberships sees no organizations", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.charlie.accessToken, `query { ${ctx.t.orgs}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.orgs });
    expect(names(res.json.data[ctx.t.orgs])).toEqual([]);
  });
  test("Alice cannot create organization without explicit permission", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{insert_${ctx.t.orgs}_one(object:{name:"org_user_created"}){id}}`);
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Bob cannot update organization even when owner in another org", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `mutation{update_${ctx.t.orgs}(where:{id:{_eq:"${ctx.id.orgA}"}},_set:{name:"renamed_by_bob"}){affected_rows}}`);
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });

  test("Alice sees only properties in org_a", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `query { ${ctx.t.props}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.props });
    expect(names(res.json.data[ctx.t.props])).toEqual(["property_a1", "property_a2"]);
  });
  test("Bob sees properties from org_a and org_b", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `query { ${ctx.t.props}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.props });
    expect(names(res.json.data[ctx.t.props])).toEqual(["property_a1", "property_a2", "property_b1"]);
  });
  test("User without memberships sees no properties", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.charlie.accessToken, `query { ${ctx.t.props}(order_by: {name: asc}) { name } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.props });
    expect(names(res.json.data[ctx.t.props])).toEqual([]);
  });

  test("Alice sees tickets from org_a regardless of creator", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `query { ${ctx.t.tickets}(order_by: {title: asc}) { title } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.tickets });
    expect(titles(res.json.data[ctx.t.tickets])).toEqual(["ticket_a1", "ticket_a2"]);
  });
  test("Bob sees tickets from org_a and org_b", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `query { ${ctx.t.tickets}(order_by: {title: asc}) { title } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.tickets });
    expect(titles(res.json.data[ctx.t.tickets])).toEqual(["ticket_a1", "ticket_a2", "ticket_b1"]);
  });
  test("User without memberships sees no tickets", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.mallory.accessToken, `query { ${ctx.t.tickets}(order_by: {title: asc}) { title } }`);
    expectHasuraSuccess(res, { operationName: ctx.t.tickets });
    expect(titles(res.json.data[ctx.t.tickets])).toEqual([]);
  });

  test("Alice can create ticket in her own organization", async () => {
    const m = `mutation($org: uuid!, $prop: uuid!, $title: String!) { insert_${ctx.t.tickets}_one(object:{organization_id:$org,property_id:$prop,title:$title,status:"open"}){title created_by_user_id} }`;
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, m, { org: ctx.id.orgA, prop: ctx.id.pA1, title: ctx.aliceNewTicketTitle });
    expectHasuraSuccess(res, { operationName: `insert_${ctx.t.tickets}_one` });
    expect(res.json.data[`insert_${ctx.t.tickets}_one`].created_by_user_id).toBe(ctx.sub.alice);
  });
  test("Alice can create ticket with null property_id in her organization", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{insert_${ctx.t.tickets}_one(object:{organization_id:"${ctx.id.orgA}",property_id:null,title:"ticket_no_property",status:"open"}){id property_id}}`
    );
    expectHasuraSuccess(res, { operationName: `insert_${ctx.t.tickets}_one` });
    expect(res.json.data[`insert_${ctx.t.tickets}_one`].property_id).toBeNull();
  });
  test("Alice can update ticket property_id to null", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA2}"}},_set:{property_id:null}){affected_rows}}`
    );
    expectHasuraSuccess(res, { operationName: `update_${ctx.t.tickets}` });
    expect(res.json.data[`update_${ctx.t.tickets}`].affected_rows).toBe(1);
  });
  test("Alice can set custom ticket status value in MVP schema", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{status:"custom_status"}){returning{id status}}}`
    );
    expectHasuraSuccess(res, { operationName: `update_${ctx.t.tickets}` });
    expect(res.json.data[`update_${ctx.t.tickets}`].returning[0].status).toBe("custom_status");
  });
  test("Alice cannot create ticket in foreign organization", async () => {
    const m = `mutation($org: uuid!, $prop: uuid!, $title: String!) { insert_${ctx.t.tickets}_one(object:{organization_id:$org,property_id:$prop,title:$title,status:"open"}){id} }`;
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, m, { org: ctx.id.orgB, prop: ctx.id.pB1, title: "f1" });
    expectHasuraError(res, { messagePattern: /permission|check|denied|not found/ });
  });
  test("Alice cannot create ticket with property from another organization", async () => {
    const m = `mutation($org: uuid!, $prop: uuid!, $title: String!) { insert_${ctx.t.tickets}_one(object:{organization_id:$org,property_id:$prop,title:$title,status:"open"}){id} }`;
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, m, { org: ctx.id.orgA, prop: ctx.id.pB1, title: "f2" });
    expectHasuraError(res, {
      codes: ["postgres-error", "permission-error", "validation-failed", "unexpected"],
      messagePattern: /database query error|property|organization|check|permission/
    });
  });
  test("User without membership cannot create ticket", async () => {
    const m = `mutation($org: uuid!, $prop: uuid!, $title: String!) { insert_${ctx.t.tickets}_one(object:{organization_id:$org,property_id:$prop,title:$title,status:"open"}){id} }`;
    const res = await hasuraGraphqlAsUser(cfg, ctx.charlie.accessToken, m, { org: ctx.id.orgA, prop: ctx.id.pA1, title: "f3" });
    expectHasuraError(res, { messagePattern: /permission|check|denied|not found/ });
  });
  test("Alice can update ticket status in her organization", async () => {
    const updateRes = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{status:"in_progress"}){affected_rows}}`);
    expectHasuraSuccess(updateRes, { operationName: `update_${ctx.t.tickets}` });
    expect(updateRes.json.data[`update_${ctx.t.tickets}`].affected_rows).toBe(1);
    const checkRes = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `query{${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}}){id status}}`);
    expectHasuraSuccess(checkRes, { operationName: ctx.t.tickets });
    expect(checkRes.json.data[ctx.t.tickets]).toHaveLength(1);
    expect(checkRes.json.data[ctx.t.tickets][0].status).toBe("in_progress");
  });
  test("Alice cannot update ticket in foreign organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tB1}"}},_set:{status:"in_progress"}){affected_rows}}`);
    expectHasuraSuccess(res, { operationName: `update_${ctx.t.tickets}` });
    expect(res.json.data[`update_${ctx.t.tickets}`].affected_rows).toBe(0);
  });
  test("Alice cannot update forbidden column organization_id", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{organization_id:"${ctx.id.orgB}"}){affected_rows}}`);
    expectHasuraError(res, { codes: "validation-failed", messagePattern: /field|organization_id|permission|unexpected/ });
  });
  test("Alice cannot update forbidden column created_by_user_id", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{created_by_user_id:"${ctx.sub.bob}"}){affected_rows}}`);
    expectHasuraError(res, { codes: "validation-failed", messagePattern: /field|created_by_user_id|permission|unexpected/ });
  });
  test("Bob cannot move ticket to property from another organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{property_id:"${ctx.id.pB1}"}){affected_rows}}`);
    expectHasuraError(res, {
      codes: ["postgres-error", "unexpected"],
      messagePattern: /database query error|property|organization|check/
    });
  });
  test("Alice cannot delete ticket even in her organization", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{delete_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}}){affected_rows}}`
    );
    expectHasuraSuccess(res, { operationName: `delete_${ctx.t.tickets}` });
    expect(res.json.data[`delete_${ctx.t.tickets}`].affected_rows).toBe(0);
  });
  test("Bob as owner can delete ticket in his organization", async () => {
    const create = await hasuraGraphqlAsUser(
      cfg,
      ctx.bob.accessToken,
      `mutation{insert_${ctx.t.tickets}_one(object:{organization_id:"${ctx.id.orgB}",property_id:"${ctx.id.pB1}",title:"owner-delete-me",status:"open"}){id}}`
    );
    expectHasuraSuccess(create, { operationName: `insert_${ctx.t.tickets}_one` });
    const ticketId = create.json.data[`insert_${ctx.t.tickets}_one`].id;
    const del = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `mutation{delete_${ctx.t.tickets}(where:{id:{_eq:"${ticketId}"}}){affected_rows}}`);
    expectHasuraSuccess(del, { operationName: `delete_${ctx.t.tickets}` });
    expect(del.json.data[`delete_${ctx.t.tickets}`].affected_rows).toBe(1);
  });
  test("Admin can delete ticket bypassing user-role restrictions", async () => {
    const res = await adminGql(`mutation($id:uuid!){delete_${ctx.t.tickets}(where:{id:{_eq:$id}}){affected_rows}}`, { id: ctx.id.tC1 });
    expectHasuraSuccess(res, { operationName: `delete_${ctx.t.tickets}` });
    expect(res.json.data[`delete_${ctx.t.tickets}`].affected_rows).toBe(1);
  });
  test("Alice can create property in her organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{insert_${ctx.t.props}_one(object:{organization_id:"${ctx.id.orgA}",name:"property_a3",address:"A3"}){name}}`);
    expectHasuraSuccess(res, { operationName: `insert_${ctx.t.props}_one` });
    expect(res.json.data[`insert_${ctx.t.props}_one`].name).toBe("property_a3");
  });
  test("Alice cannot create property in foreign organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{insert_${ctx.t.props}_one(object:{organization_id:"${ctx.id.orgB}",name:"property_b2",address:"B2"}){id}}`);
    expectHasuraError(res, { messagePattern: /permission|check|denied|not found/ });
  });
  test("Alice cannot update foreign property", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pB1}"}},_set:{name:"renamed"}){affected_rows}}`);
    expectHasuraSuccess(res, { operationName: `update_${ctx.t.props}` });
    expect(res.json.data[`update_${ctx.t.props}`].affected_rows).toBe(0);
  });
  test("Alice cannot delete property under employee role", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{delete_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pA1}"}}){affected_rows}}`
    );
    expectHasuraSuccess(res, { operationName: `delete_${ctx.t.props}` });
    expect(res.json.data[`delete_${ctx.t.props}`].affected_rows).toBe(0);
  });
  test("Manager cannot delete ticket inside their organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.mike.accessToken, `mutation{delete_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA2}"}}){affected_rows}}`);
    expectHasuraSuccess(res, { operationName: `delete_${ctx.t.tickets}` });
    expect(res.json.data[`delete_${ctx.t.tickets}`].affected_rows).toBe(0);
  });
  test("Manager cannot delete property inside their organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.mike.accessToken, `mutation{delete_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pA2}"}}){affected_rows}}`);
    expectHasuraSuccess(res, { operationName: `delete_${ctx.t.props}` });
    expect(res.json.data[`delete_${ctx.t.props}`].affected_rows).toBe(0);
  });
  test("Bob as owner can delete property and linked tickets get property_id = null", async () => {
    const del = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, `mutation{delete_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pB1}"}}){affected_rows}}`);
    expectHasuraSuccess(del, { operationName: `delete_${ctx.t.props}` });
    expect(del.json.data[`delete_${ctx.t.props}`].affected_rows).toBe(1);

    const check = await adminGql(
      `query($id: uuid!){ ${ctx.t.tickets}(where:{id:{_eq:$id}}){ id property_id organization_id } }`,
      { id: ctx.id.tB1 }
    );
    expectHasuraSuccess(check, { operationName: ctx.t.tickets });
    const rows = check.json.data[ctx.t.tickets];
    expect(rows).toHaveLength(1);
    expect(rows[0].organization_id).toBe(ctx.id.orgB);
    expect(rows[0].property_id).toBeNull();
  });
  test("Alice cannot add herself to a foreign organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{insert_${ctx.t.members}_one(object:{organization_id:"${ctx.id.orgB}",user_id:"${ctx.sub.alice}",role:"employee"}){organization_id}}`);
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Alice cannot add another user to her organization", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{insert_${ctx.t.members}_one(object:{organization_id:"${ctx.id.orgA}",user_id:"${ctx.sub.mallory}",role:"employee"}){organization_id}}`);
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Alice cannot update membership role to escalate privileges", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{update_${ctx.t.members}(where:{organization_id:{_eq:"${ctx.id.orgA}"},user_id:{_eq:"${ctx.sub.alice}"}},_set:{role:"owner"}){affected_rows}}`
    );
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Alice cannot delete membership rows", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{
        delete_${ctx.t.members}(where:{organization_id:{_eq:"${ctx.id.orgA}"},user_id:{_eq:"${ctx.sub.bob}"}}){
          affected_rows
        }
      }`
    );
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Alice cannot delete organization rows", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{ delete_${ctx.t.orgs}(where:{id:{_eq:"${ctx.id.orgA}"}}){ affected_rows } }`
    );
    expectHasuraError(res, { messagePattern: /field.*not found|permission|denied|validation|unexpected/ });
  });
  test("Admin deleting organization cascades tickets, properties and employees", async () => {
    const orgDeleteId = crypto.randomUUID();
    const propDeleteId = crypto.randomUUID();
    const ticketDeleteId = crypto.randomUUID();

    await hasuraAdminRunSql(
      cfg,
      `INSERT INTO public.${ctx.t.orgs}(id,name) VALUES 
        ('${orgDeleteId}','org_delete_target');
       INSERT INTO public.${ctx.t.members}(organization_id,user_id,role) VALUES 
        ('${orgDeleteId}','${ctx.sub.bob}','owner');
       INSERT INTO public.${ctx.t.props}(id,organization_id,name,address) VALUES 
        ('${propDeleteId}','${orgDeleteId}','prop_delete_target','X');
       INSERT INTO public.${ctx.t.tickets}(id,organization_id,property_id,created_by_user_id,title,description,status) VALUES 
        ('${ticketDeleteId}','${orgDeleteId}','${propDeleteId}','${ctx.sub.bob}','ticket_delete_target','X','open');`
    );

    const del = await adminGql(
      `mutation($id:uuid!){ delete_${ctx.t.orgs}(where:{id:{_eq:$id}}){ affected_rows } }`,
      { id: orgDeleteId }
    );
    expectHasuraSuccess(del, { operationName: `delete_${ctx.t.orgs}` });
    expect(del.json.data[`delete_${ctx.t.orgs}`].affected_rows).toBe(1);

    const check = await adminGql(
      `query($org: uuid!){
        orgs: ${ctx.t.orgs}(where:{id:{_eq:$org}}){id}
        members: ${ctx.t.members}(where:{organization_id:{_eq:$org}}){organization_id}
        props: ${ctx.t.props}(where:{organization_id:{_eq:$org}}){id}
        tickets: ${ctx.t.tickets}(where:{organization_id:{_eq:$org}}){id}
      }`,
      { org: orgDeleteId }
    );
    expectHasuraSuccess(check);
    expect(check.json.data.orgs).toHaveLength(0);
    expect(check.json.data.members).toHaveLength(0);
    expect(check.json.data.props).toHaveLength(0);
    expect(check.json.data.tickets).toHaveLength(0);
  });
  test("Request without token cannot access tickets", async () => {
    const res = await hasuraGraphqlAsUser(cfg, "", `query{${ctx.t.tickets}{id}}`);
    expectHasuraError(res, { messagePattern: /authorization|jwt|token|access|invalid/ });
  });
  test("Request without token cannot execute delete mutations", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      "",
      `mutation{ delete_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}}){ affected_rows } }`
    );
    expectHasuraError(res, { messagePattern: /authorization|jwt|token|access|invalid/ });
  });
  test("Request without token cannot execute insert mutations", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      "",
      `mutation{insert_${ctx.t.tickets}_one(object:{organization_id:"${ctx.id.orgA}",property_id:"${ctx.id.pA1}",title:"anon-insert",status:"open"}){id}}`
    );
    expectHasuraError(res, { messagePattern: /authorization|jwt|token|access|invalid/ });
  });
  test("Request without token cannot execute update mutations", async () => {
    const res = await hasuraGraphqlAsUser(
      cfg,
      "",
      `mutation{update_${ctx.t.tickets}(where:{id:{_eq:"${ctx.id.tA1}"}},_set:{status:"closed"}){affected_rows}}`
    );
    expectHasuraError(res, { messagePattern: /authorization|jwt|token|access|invalid/ });
  });

  test("Inserted ticket is visible only within same organization", async () => {
    const leak = ctx.aliceNewTicketTitle;
    const q = `query { ${ctx.t.tickets}(order_by: {title: asc}) { title } }`;
    const aliceRes = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, q);
    const bobRes = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, q);
    const charlieRes = await hasuraGraphqlAsUser(cfg, ctx.charlie.accessToken, q);
    expectHasuraSuccess(aliceRes, { operationName: ctx.t.tickets });
    expectHasuraSuccess(bobRes, { operationName: ctx.t.tickets });
    expectHasuraSuccess(charlieRes, { operationName: ctx.t.tickets });
    const aliceSeen = titles(aliceRes.json.data[ctx.t.tickets]);
    const bobSeen = titles(bobRes.json.data[ctx.t.tickets]);
    const charlieSeen = titles(charlieRes.json.data[ctx.t.tickets]);
    expect(aliceSeen).toContain(leak);
    expect(bobSeen).toContain(leak);
    expect(charlieSeen).not.toContain(leak);
  });

  test("User cannot spoof created_by_user_id on ticket insert", async () => {
    const m = `mutation {
      insert_${ctx.t.tickets}_one(object:{
        organization_id:"${ctx.id.orgA}",
        property_id:"${ctx.id.pA1}",
        title:"spoof-author",
        status:"open",
        created_by_user_id:"${ctx.sub.bob}"
      }){ id created_by_user_id }
    }`;
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, m);
    expectHasuraError(res, { codes: "validation-failed", messagePattern: /created_by_user_id|field/ });
  });

  test("Membership select returns only employees of user's organizations", async () => {
    const q = `query { ${ctx.t.members}(order_by: {user_id: asc}) { user_id organization_id } }`;
    const alice = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, q);
    const bob = await hasuraGraphqlAsUser(cfg, ctx.bob.accessToken, q);
    expectHasuraSuccess(alice, { operationName: ctx.t.members });
    expectHasuraSuccess(bob, { operationName: ctx.t.members });
    const aliceRows = alice.json.data[ctx.t.members];
    const bobRows = bob.json.data[ctx.t.members];
    expect(aliceRows).toHaveLength(3); // org_a members: Alice + Bob + Mike(manager)
    expect(new Set(aliceRows.map((r) => r.organization_id))).toEqual(new Set([ctx.id.orgA]));
    expect(bobRows).toHaveLength(4); // org_a + org_b members
  });

  test("Request without token cannot access organizations or properties", async () => {
    const orgsRes = await hasuraGraphqlAsUser(cfg, "", `query{${ctx.t.orgs}{id}}`);
    const propsRes = await hasuraGraphqlAsUser(cfg, "", `query{${ctx.t.props}{id}}`);
    expectHasuraError(orgsRes, { messagePattern: /authorization|jwt|token|access|invalid/ });
    expectHasuraError(propsRes, { messagePattern: /authorization|jwt|token|access|invalid/ });
  });
  test("Alice cannot update forbidden property column organization_id", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pA1}"}},_set:{organization_id:"${ctx.id.orgB}"}){affected_rows}}`);
    expectHasuraError(res, { codes: "validation-failed", messagePattern: /field|organization_id|permission|unexpected/ });
  });
  test("Alice cannot update forbidden property column id", async () => {
    const res = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `mutation{update_${ctx.t.props}(where:{id:{_eq:"${ctx.id.pA1}"}},_set:{id:"${crypto.randomUUID()}"}){affected_rows}}`);
    expectHasuraError(res, { codes: "validation-failed", messagePattern: /field|id|permission|unexpected/ });
  });
  test("Admin can promote manager to owner and rights are applied immediately", async () => {
    const promote = await adminGql(
      `mutation($org:uuid!, $user:String!){update_${ctx.t.members}(where:{organization_id:{_eq:$org},user_id:{_eq:$user}},_set:{role:"owner"}){affected_rows}}`,
      { org: ctx.id.orgA, user: ctx.sub.mike }
    );
    expectHasuraSuccess(promote, { operationName: `update_${ctx.t.members}` });
    expect(promote.json.data[`update_${ctx.t.members}`].affected_rows).toBe(1);

    const createProperty = await hasuraGraphqlAsUser(
      cfg,
      ctx.bob.accessToken,
      `mutation{insert_${ctx.t.props}_one(object:{organization_id:"${ctx.id.orgA}",name:"property_owner_promo",address:"AP"}){id}}`
    );
    expectHasuraSuccess(createProperty, { operationName: `insert_${ctx.t.props}_one` });
    const propertyId = createProperty.json.data[`insert_${ctx.t.props}_one`].id;

    const deleteByMike = await hasuraGraphqlAsUser(
      cfg,
      ctx.mike.accessToken,
      `mutation{delete_${ctx.t.props}(where:{id:{_eq:"${propertyId}"}}){affected_rows}}`
    );
    expectHasuraSuccess(deleteByMike, { operationName: `delete_${ctx.t.props}` });
    expect(deleteByMike.json.data[`delete_${ctx.t.props}`].affected_rows).toBe(1);
  });
  test("Revoking membership removes access for existing token", async () => {
    const revoke = await adminGql(
      `mutation($org:uuid!, $user:String!){delete_${ctx.t.members}(where:{organization_id:{_eq:$org},user_id:{_eq:$user}}){affected_rows}}`,
      { org: ctx.id.orgA, user: ctx.sub.alice }
    );
    expectHasuraSuccess(revoke, { operationName: `delete_${ctx.t.members}` });
    expect(revoke.json.data[`delete_${ctx.t.members}`].affected_rows).toBe(1);

    const orgsAfterRevoke = await hasuraGraphqlAsUser(cfg, ctx.alice.accessToken, `query{${ctx.t.orgs}{id name}}`);
    expectHasuraSuccess(orgsAfterRevoke, { operationName: ctx.t.orgs });
    expect(orgsAfterRevoke.json.data[ctx.t.orgs]).toEqual([]);

    const createAfterRevoke = await hasuraGraphqlAsUser(
      cfg,
      ctx.alice.accessToken,
      `mutation{insert_${ctx.t.tickets}_one(object:{organization_id:"${ctx.id.orgA}",property_id:"${ctx.id.pA1}",title:"after-revoke",status:"open"}){id}}`
    );
    expectHasuraError(createAfterRevoke, { messagePattern: /permission|denied|check|not found|unexpected/ });
  });
});
