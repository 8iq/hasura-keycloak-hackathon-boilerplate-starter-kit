# Ticket System Authorization Test Plan

Scope: verify row-level authorization for `organizations`, `organization_employees`, `properties`, and `tickets` in Hasura.

## 1) Authorization model

- Access is based on membership records in `organization_employees`.
- JWT must include `x-hasura-user-id`; no `x-hasura-org-id` is required.
- A user can access org-scoped rows only when:

```text
row.organization_id is linked to organization_employees
organization_employees.user_id = X-Hasura-User-Id
```

- DB trigger must enforce:

```text
tickets.property_id is NULL or belongs to the same organization_id as the ticket
```

## 2) Permission contract (role `user`)

### `organizations`

- `select`: allowed via membership.
- `insert`, `update`, `delete`: not exposed to regular users in MVP.

### `organization_employees`

- `select`: allowed only for orgs where the user is a member.
- `insert`, `update`, `delete`: not exposed to regular users.

### `properties`

- `select`: allowed via membership.
- `insert`: allowed only into user organizations.
- `update`: allowed in user organizations; editable columns only:

```text
name
address
```

- `delete`: allowed only for members with `role = owner` in that organization.

### `tickets`

- `select`: allowed via membership.
- `insert`: allowed only into user organizations.
- `insert` preset:

```text
created_by_user_id = X-Hasura-User-Id
```

- `update`: allowed in user organizations; editable columns only:

```text
title
description
status
property_id
```

- `delete`: allowed only for members with `role = owner` in that organization.

## 3) Data integrity constraints

Recommended DB constraints for stable behavior and predictable authz:

### Core keys and references

- `users.id` PK.
- `organizations.id` PK.
- `organization_employees` PK: (`organization_id`, `user_id`).
- FKs:
  - `organization_employees.organization_id -> organizations.id ON DELETE CASCADE`
  - `organization_employees.user_id -> users.id ON DELETE CASCADE`
  - `properties.organization_id -> organizations.id ON DELETE CASCADE`
  - `tickets.organization_id -> organizations.id ON DELETE CASCADE`
  - `tickets.property_id -> properties.id ON DELETE SET NULL`
  - `tickets.created_by_user_id -> users.id`

### Domain checks

- `organization_employees.role IN ('employee', 'manager', 'owner')`.
- `tickets.status` either:
  - strict enum/check (recommended after MVP), or
  - open text in MVP (current behavior in tests).
- `properties.name` and `tickets.title` must be `NOT NULL` and non-empty (check `length(trim(...)) > 0`).

### Uniqueness and anti-duplication

- `users.email` UNIQUE.
- `organizations.name` UNIQUE (or unique within tenant namespace if needed later).
- Optional but useful: unique property name inside org:

```text
UNIQUE (organization_id, name)
```

### Cross-table consistency

- Keep trigger that validates:

```text
tickets.property_id IS NULL OR properties.organization_id = tickets.organization_id
```

- Add an index for permission paths:

```text
organization_employees (user_id, organization_id)
properties (organization_id)
tickets (organization_id)
```

## 4) Seed data used by tests

### Users

```text
alice
bob
charlie
mallory
mike
```

### Organizations

```text
org_a
org_b
org_c
```

### Memberships

```text
Alice   -> org_a (employee)
Bob     -> org_a (employee)
Mike    -> org_a (manager)
Bob     -> org_b (owner)
Charlie -> none
Mallory -> none
```

### Properties

```text
property_a1 -> org_a
property_a2 -> org_a
property_b1 -> org_b
property_c1 -> org_c
```

### Tickets

```text
ticket_a1 -> org_a, property_a1
ticket_a2 -> org_a, property_a2
ticket_b1 -> org_b, property_b1
ticket_c1 -> org_c, property_c1
```

## 5) Test checklist

### Visibility rules

- Single-org user sees only own org data (`alice` -> `org_a`).
- Multi-org user sees data from all memberships (`bob` -> `org_a`, `org_b`).
- Users without memberships (`charlie`, `mallory`) see no org/property/ticket rows.
- `organization_employees.select` returns only members of user-visible organizations.

### Ticket write rules

- User can create ticket in own org.
- User can create ticket with `property_id = null`.
- User cannot create ticket in foreign org.
- User cannot create/update ticket with cross-org property.
- User can update ticket in own org; cannot update foreign ticket.
- User cannot update forbidden columns (`organization_id`, `created_by_user_id`).
- User cannot spoof `created_by_user_id` on insert.

### Property write rules

- User can create property in own org; cannot in foreign org.
- User can update own-org property; cannot update foreign property.
- User cannot update forbidden columns (`id`, `organization_id`).

### Delete and role rules

- `employee` and `manager` cannot delete tickets/properties.
- `owner` can delete tickets/properties in own org.
- Deleting a property sets linked `tickets.property_id` to `NULL` (`ON DELETE SET NULL`).

### Membership/org mutation restrictions

- User cannot insert/update/delete membership rows.
- User cannot delete organization rows.
- User cannot create/update organization rows in MVP.

### Admin and unauthenticated behavior

- Admin can delete tickets bypassing user-role restrictions.
- Admin can delete organization with cascade to memberships/properties/tickets.
- Requests without token cannot read orgs/properties/tickets and cannot run insert/update/delete mutations.

### Dynamic authorization checks

- Promoting a member to `owner` grants delete rights immediately.
- Revoking membership removes read/write access even for an already issued token.

---

[1]: https://hasura.io/docs/2.0/auth/authorization/permissions/row-level-permissions/ "Configure Row Permissions | Hasura GraphQL Docs"
