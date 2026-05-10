#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="$SCRIPT_DIR/.env"

log() {
  printf '[init] %s\n' "$*"
}

warn() {
  printf '[init][warn] %s\n' "$*" >&2
}

fail() {
  printf '[init][error] %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command is missing: $1"
}

trim_quotes() {
  local v="$1"
  if [[ "$v" =~ ^\".*\"$ ]]; then
    v="${v:1:${#v}-2}"
  elif [[ "$v" =~ ^\'.*\'$ ]]; then
    v="${v:1:${#v}-2}"
  fi
  printf '%s' "$v"
}

env_file_value() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0

  local line
  line="$(awk -F= -v key="$key" '$1==key {print; exit}' "$ENV_FILE" 2>/dev/null || true)"
  [[ -n "$line" ]] || return 0

  local value="${line#*=}"
  trim_quotes "$value"
}

resolve_default_expr() {
  local expr="$1"
  local ref_key ref_fallback value=""

  if [[ "$expr" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\:\-(.*)\}$ ]]; then
    ref_key="${BASH_REMATCH[1]}"
    ref_fallback="${BASH_REMATCH[2]}"

    value="${!ref_key-}"
    if [[ -z "$value" ]]; then
      value="$(env_file_value "$ref_key")"
    fi
    if [[ -z "$value" ]]; then
      value="$(compose_default_value "$ref_key")"
    fi
    if [[ -z "$value" ]]; then
      value="$(resolve_default_expr "$ref_fallback")"
    fi

    printf '%s' "$value"
    return 0
  fi

  if [[ "$expr" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\:\?(.*)\}$ ]]; then
    ref_key="${BASH_REMATCH[1]}"

    value="${!ref_key-}"
    if [[ -z "$value" ]]; then
      value="$(env_file_value "$ref_key")"
    fi
    if [[ -z "$value" ]]; then
      value="$(compose_default_value "$ref_key")"
    fi

    printf '%s' "$value"
    return 0
  fi

  printf '%s' "$expr"
}

compose_default_value() {
  local key="$1"
  [[ -f "$COMPOSE_FILE" ]] || return 0

  local content prefix rest
  content="$(<"$COMPOSE_FILE")"
  prefix="\${${key}:-"
  rest="$content"

  while [[ "$rest" == *"$prefix"* ]]; do
    rest="${rest#*"$prefix"}"

    local i=0 depth=1 ch extracted=""
    while (( i < ${#rest} )); do
      ch="${rest:i:1}"
      if [[ "$ch" == "{" ]]; then
        ((depth++))
        extracted+="$ch"
      elif [[ "$ch" == "}" ]]; then
        ((depth--))
        if (( depth == 0 )); then
          resolve_default_expr "$extracted"
          return 0
        fi
        extracted+="$ch"
      else
        extracted+="$ch"
      fi
      ((i++))
    done
  done
}

resolve_setting() {
  local key="$1"
  local fallback="${2:-}"
  local value=""

  value="${!key-}"
  if [[ -z "$value" ]]; then
    value="$(env_file_value "$key")"
  fi
  if [[ -z "$value" ]]; then
    value="$(compose_default_value "$key")"
  fi
  if [[ -z "$value" ]]; then
    value="$fallback"
  fi

  printf '%s' "$value"
}

append_env_if_missing() {
  local key="$1"
  local value="$2"
  [[ -f "$ENV_FILE" ]] || touch "$ENV_FILE"

  if awk -F= -v key="$key" '$1==key {found=1} END{exit found?0:1}' "$ENV_FILE"; then
    return 0
  fi

  printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  log "Added missing $key to .env"
}

random_secret() {
  local secret
  set +o pipefail
  secret="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 48)"
  set -o pipefail
  printf '%s' "$secret"
}

ensure_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    return 0
  fi

  local postgres_password hasura_admin_secret keycloak_admin_password
  postgres_password="$(random_secret)"
  hasura_admin_secret="$(random_secret)"
  keycloak_admin_password="$(random_secret)"

  cat >"$ENV_FILE" <<EOF
POSTGRES_PASSWORD=$postgres_password
HASURA_GRAPHQL_ADMIN_SECRET=$hasura_admin_secret
KEYCLOAK_ADMIN_PASSWORD=$keycloak_admin_password
EOF

  log "Created .env with generated secrets"
}

wait_http_ok() {
  local name="$1"
  local url="$2"
  local max_tries="${3:-60}"

  local i=1
  while (( i <= max_tries )); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      log "$name is ready: $url"
      return 0
    fi
    sleep 2
    ((i++))
  done

  fail "$name is not ready after $((max_tries * 2))s: $url"
}

sql_escape_literal() {
  printf "%s" "$1" | sed "s/'/''/g"
}

sql_quote_ident() {
  local ident="${1//\"/\"\"}"
  printf '"%s"' "$ident"
}

wait_postgres_ready() {
  local max_tries="${1:-60}"
  local i=1
  while (( i <= max_tries )); do
    if docker compose exec -T postgres pg_isready -U "$POSTGRES_USER" -d postgres >/dev/null 2>&1; then
      log "Postgres is ready"
      return 0
    fi
    sleep 2
    ((i++))
  done
  fail "Postgres is not ready after $((max_tries * 2))s"
}

postgres_exec() {
  local sql="$1"
  docker compose exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "$sql" >/dev/null
}

postgres_db_exec() {
  local db="$1"
  local sql="$2"
  docker compose exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" -c "$sql" >/dev/null
}

ensure_postgres_storage() {
  local label="$1"
  local target_db="$2"
  local target_user="$3"
  local target_password="$4"

  if [[ "$target_user" == "$POSTGRES_USER" && "$target_password" != "$POSTGRES_PASSWORD" ]]; then
    fail "$label password must match POSTGRES_PASSWORD when user equals POSTGRES_USER"
  fi

  if [[ "$target_db" == "$POSTGRES_DB" && "$target_user" == "$POSTGRES_USER" ]]; then
    log "$label storage uses primary database settings"
    return 0
  fi

  local target_user_ident target_db_ident target_user_lit target_password_lit target_db_lit
  target_user_ident="$(sql_quote_ident "$target_user")"
  target_db_ident="$(sql_quote_ident "$target_db")"
  target_user_lit="$(sql_escape_literal "$target_user")"
  target_password_lit="$(sql_escape_literal "$target_password")"
  target_db_lit="$(sql_escape_literal "$target_db")"

  postgres_exec "DO \$\$
DECLARE
  role_name text := '$target_user_lit';
  role_password text := '$target_password_lit';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', role_name, role_password);
  ELSE
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', role_name, role_password);
  END IF;
END
\$\$;"
  log "$label role is ready: $target_user"

  local db_exists
  db_exists="$(
    docker compose exec -T postgres \
      psql -tA -U "$POSTGRES_USER" -d postgres \
      -c "SELECT 1 FROM pg_database WHERE datname = '$target_db_lit';" \
      | tr -d '[:space:]'
  )"

  if [[ "$db_exists" != "1" ]]; then
    postgres_exec "CREATE DATABASE $target_db_ident OWNER $target_user_ident;"
    log "$label database created: $target_db"
  else
    postgres_exec "ALTER DATABASE $target_db_ident OWNER TO $target_user_ident;"
    log "$label database owner ensured: $target_db -> $target_user"
  fi

  postgres_exec "GRANT CONNECT, TEMP ON DATABASE $target_db_ident TO $target_user_ident;"
  postgres_db_exec "$target_db" "GRANT USAGE, CREATE ON SCHEMA public TO $target_user_ident;"
  log "$label database grants are ready"
}

ensure_hasura_metadata_storage() {
  ensure_postgres_storage "Metadata" "$POSTGRES_METADATA_DB" "$POSTGRES_METADATA_USER" "$POSTGRES_METADATA_PASSWORD"
}

ensure_keycloak_storage() {
  ensure_postgres_storage "Keycloak" "$KEYCLOAK_DB_DATABASE" "$KEYCLOAK_DB_USER" "$KEYCLOAK_DB_PASSWORD"
}

kc_api() {
  local method="$1"
  local path="$2"
  local data="${3:-}"

  if [[ -n "$data" ]]; then
    curl -fsS -X "$method" "$KEYCLOAK_PUBLIC_URL$path" \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      -H "Content-Type: application/json" \
      -d "$data"
  else
    curl -fsS -X "$method" "$KEYCLOAK_PUBLIC_URL$path" \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      -H "Content-Type: application/json"
  fi
}

kc_http_code() {
  local method="$1"
  local path="$2"
  curl -sS -o /dev/null -w "%{http_code}" -X "$method" "$KEYCLOAK_PUBLIC_URL$path" \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json"
}

ensure_realm() {
  local code payload
  code="$(kc_http_code GET "/admin/realms/$KEYCLOAK_REALM")"

  payload="$(cat <<JSON
{
  "realm": "$KEYCLOAK_REALM",
  "enabled": true,
  "registrationAllowed": true,
  "eventsEnabled": true,
  "eventsExpiration": $KEYCLOAK_EVENTS_EXPIRATION_SECONDS,
  "loginWithEmailAllowed": true,
  "attributes": {
    "frontendUrl": "$KEYCLOAK_REALM_FRONTEND_URL"
  }
}
JSON
)"

  if [[ "$code" == "200" ]]; then
    kc_api PUT "/admin/realms/$KEYCLOAK_REALM" "$payload" >/dev/null
    log "Realm updated: $KEYCLOAK_REALM"
    return 0
  fi

  if [[ "$code" != "404" ]]; then
    fail "Unexpected response while checking realm $KEYCLOAK_REALM: HTTP $code"
  fi

  kc_api POST "/admin/realms" "$payload" >/dev/null
  log "Realm created: $KEYCLOAK_REALM"
}

upsert_client() {
  local search_response client_uuid payload
  search_response="$(kc_api GET "/admin/realms/$KEYCLOAK_REALM/clients?clientId=$KEYCLOAK_CLIENT_ID")"
  client_uuid="$(printf '%s' "$search_response" | jq -r '.[0].id // empty')"

  payload="$(cat <<JSON
{
  "clientId": "$KEYCLOAK_CLIENT_ID",
  "name": "Frontend SPA",
  "enabled": true,
  "publicClient": true,
  "protocol": "openid-connect",
  "standardFlowEnabled": true,
  "implicitFlowEnabled": false,
  "directAccessGrantsEnabled": true,
  "serviceAccountsEnabled": false,
  "redirectUris": ["$KEYCLOAK_FRONTEND_ORIGIN/*"],
  "webOrigins": ["$KEYCLOAK_FRONTEND_ORIGIN"],
  "attributes": {
    "pkce.code.challenge.method": "S256"
  }
}
JSON
)"

  if [[ -z "$client_uuid" ]]; then
    kc_api POST "/admin/realms/$KEYCLOAK_REALM/clients" "$payload" >/dev/null
    search_response="$(kc_api GET "/admin/realms/$KEYCLOAK_REALM/clients?clientId=$KEYCLOAK_CLIENT_ID")"
    client_uuid="$(printf '%s' "$search_response" | jq -r '.[0].id // empty')"
    [[ -n "$client_uuid" ]] || fail "Client was not created: $KEYCLOAK_CLIENT_ID"
    log "Client created: $KEYCLOAK_CLIENT_ID"
  else
    kc_api PUT "/admin/realms/$KEYCLOAK_REALM/clients/$client_uuid" "$payload" >/dev/null
    log "Client updated: $KEYCLOAK_CLIENT_ID"
  fi

  KEYCLOAK_CLIENT_UUID="$client_uuid"
}

ensure_realm_role() {
  local code
  code="$(kc_http_code GET "/admin/realms/$KEYCLOAK_REALM/roles/$HASURA_DEFAULT_ROLE")"

  if [[ "$code" == "200" ]]; then
    log "Realm role exists: $HASURA_DEFAULT_ROLE"
    return 0
  fi

  if [[ "$code" != "404" ]]; then
    fail "Unexpected response while checking role $HASURA_DEFAULT_ROLE: HTTP $code"
  fi

  kc_api POST "/admin/realms/$KEYCLOAK_REALM/roles" "{
    \"name\": \"$HASURA_DEFAULT_ROLE\",
    \"description\": \"Default Hasura role\"
  }" >/dev/null
  log "Realm role created: $HASURA_DEFAULT_ROLE"
}

ensure_default_role_for_new_users() {
  local default_role_name role_json role_assigned
  default_role_name="default-roles-$KEYCLOAK_REALM"
  role_json="$(kc_api GET "/admin/realms/$KEYCLOAK_REALM/roles/$HASURA_DEFAULT_ROLE")"

  role_assigned="$(
    kc_api GET "/admin/realms/$KEYCLOAK_REALM/roles/$default_role_name/composites" \
      | jq -r --arg role "$HASURA_DEFAULT_ROLE" 'any(.[]; .name == $role)'
  )"

  if [[ "$role_assigned" == "true" ]]; then
    log "Default realm role already includes: $HASURA_DEFAULT_ROLE"
    return 0
  fi

  kc_api POST "/admin/realms/$KEYCLOAK_REALM/roles/$default_role_name/composites" "[$role_json]" >/dev/null
  log "Added $HASURA_DEFAULT_ROLE to $default_role_name"
}

mapper_id_by_name() {
  local name="$1"
  kc_api GET "/admin/realms/$KEYCLOAK_REALM/clients/$KEYCLOAK_CLIENT_UUID/protocol-mappers/models" \
    | jq -r --arg name "$name" '.[] | select(.name == $name) | .id' \
    | head -n1
}

ensure_mapper() {
  local name="$1"
  local payload="$2"
  local mapper_id
  mapper_id="$(mapper_id_by_name "$name")"

  if [[ -z "$mapper_id" ]]; then
    kc_api POST "/admin/realms/$KEYCLOAK_REALM/clients/$KEYCLOAK_CLIENT_UUID/protocol-mappers/models" "$payload" >/dev/null
    log "Mapper created: $name"
  else
    kc_api DELETE "/admin/realms/$KEYCLOAK_REALM/clients/$KEYCLOAK_CLIENT_UUID/protocol-mappers/models/$mapper_id" >/dev/null
    kc_api POST "/admin/realms/$KEYCLOAK_REALM/clients/$KEYCLOAK_CLIENT_UUID/protocol-mappers/models" "$payload" >/dev/null
    log "Mapper refreshed: $name"
  fi
}

ensure_hasura_claim_mappers() {
  ensure_mapper "hasura-default-role" "$(cat <<JSON
{
  "name": "hasura-default-role",
  "protocol": "openid-connect",
  "protocolMapper": "oidc-hardcoded-claim-mapper",
  "config": {
    "access.token.claim": "true",
    "id.token.claim": "false",
    "userinfo.token.claim": "false",
    "claim.name": "x-hasura-default-role",
    "jsonType.label": "String",
    "claim.value": "$HASURA_DEFAULT_ROLE"
  }
}
JSON
)"

  ensure_mapper "hasura-allowed-roles" "$(cat <<JSON
{
  "name": "hasura-allowed-roles",
  "protocol": "openid-connect",
  "protocolMapper": "oidc-usermodel-realm-role-mapper",
  "config": {
    "access.token.claim": "true",
    "id.token.claim": "false",
    "userinfo.token.claim": "false",
    "claim.name": "x-hasura-allowed-roles",
    "jsonType.label": "String",
    "multivalued": "true"
  }
}
JSON
)"

  ensure_mapper "hasura-user-id" "$(cat <<JSON
{
  "name": "hasura-user-id",
  "protocol": "openid-connect",
  "protocolMapper": "oidc-usermodel-property-mapper",
  "config": {
    "access.token.claim": "true",
    "id.token.claim": "false",
    "userinfo.token.claim": "false",
    "claim.name": "x-hasura-user-id",
    "jsonType.label": "String",
    "user.attribute": "id"
  }
}
JSON
)"
}

check_hasura_jwt_enabled() {
  local payload http_code
  http_code="$(
    curl -sS -o /tmp/init_hasura_config.json -w "%{http_code}" \
      "$HASURA_API_URL/v1alpha1/config" \
      -H "X-Hasura-Admin-Secret: $HASURA_GRAPHQL_ADMIN_SECRET"
  )"

  if [[ "$http_code" == "404" ]]; then
    log "Hasura config API is disabled on hasura-api (expected when graphql-only API is enabled)"
    return 0
  fi

  if [[ "$http_code" != "200" ]]; then
    warn "Cannot verify is_jwt_set via /v1alpha1/config (HTTP $http_code)"
    return 0
  fi

  payload="$(cat /tmp/init_hasura_config.json)"

  local is_jwt_set
  is_jwt_set="$(printf '%s' "$payload" | jq -r '.is_jwt_set // false')"

  if [[ "$is_jwt_set" != "true" ]]; then
    warn "Hasura reports is_jwt_set=false. Verify HASURA_GRAPHQL_JWT_SECRET in docker-compose.yml."
  else
    log "Hasura JWT auth is enabled"
  fi
}

user_id_by_username() {
  local username="$1"
  kc_api GET "/admin/realms/$KEYCLOAK_REALM/users?exact=true&username=$username" \
    | jq -r '.[0].id // empty'
}

ensure_test_user() {
  local user_id
  user_id="$(user_id_by_username "$KEYCLOAK_TEST_USERNAME")"
  local test_email
  test_email="$(printf '%s' "$KEYCLOAK_TEST_USERNAME" | tr -cs '[:alnum:]' '-' | tr '[:upper:]' '[:lower:]')@example.local"

  if [[ -n "$user_id" ]]; then
    kc_api DELETE "/admin/realms/$KEYCLOAK_REALM/users/$user_id" >/dev/null
    log "Test user recreated: $KEYCLOAK_TEST_USERNAME"
  fi

  kc_api POST "/admin/realms/$KEYCLOAK_REALM/users" "{
    \"username\": \"$KEYCLOAK_TEST_USERNAME\",
    \"firstName\": \"Init\",
    \"lastName\": \"User\",
    \"enabled\": true,
    \"emailVerified\": true,
    \"email\": \"$test_email\",
    \"requiredActions\": [],
    \"credentials\": [
      {
        \"type\": \"password\",
        \"value\": \"$KEYCLOAK_TEST_PASSWORD\",
        \"temporary\": false
      }
    ]
  }" >/dev/null
  user_id="$(user_id_by_username "$KEYCLOAK_TEST_USERNAME")"
  [[ -n "$user_id" ]] || fail "Cannot create test user: $KEYCLOAK_TEST_USERNAME"
  log "Test user ready: $KEYCLOAK_TEST_USERNAME"

  local role_json role_assigned
  role_json="$(kc_api GET "/admin/realms/$KEYCLOAK_REALM/roles/$HASURA_DEFAULT_ROLE")"
  role_assigned="$(
    kc_api GET "/admin/realms/$KEYCLOAK_REALM/users/$user_id/role-mappings/realm" \
      | jq -r --arg role "$HASURA_DEFAULT_ROLE" 'any(.[]; .name == $role)'
  )"
  if [[ "$role_assigned" != "true" ]]; then
    kc_api POST "/admin/realms/$KEYCLOAK_REALM/users/$user_id/role-mappings/realm" "[$role_json]" >/dev/null
    log "Assigned role $HASURA_DEFAULT_ROLE to $KEYCLOAK_TEST_USERNAME"
  fi
}

run_integration_check() {
  log "Running integration check (Keycloak token -> Hasura GraphQL)"

  local user_token
  user_token="$(
    curl -fsS -X POST "$KEYCLOAK_PUBLIC_URL/realms/$KEYCLOAK_REALM/protocol/openid-connect/token" \
      -H "Content-Type: application/x-www-form-urlencoded" \
      --data-urlencode "grant_type=password" \
      --data-urlencode "client_id=$KEYCLOAK_CLIENT_ID" \
      --data-urlencode "username=$KEYCLOAK_TEST_USERNAME" \
      --data-urlencode "password=$KEYCLOAK_TEST_PASSWORD" \
      | jq -r '.access_token'
  )"
  [[ -n "$user_token" && "$user_token" != "null" ]] || fail "Cannot get user access token for integration check"

  local gql_code
  gql_code="$(
    curl -sS -o /tmp/init_hasura_graphql_check.json -w "%{http_code}" \
      "$HASURA_API_URL/v1/graphql" \
      -H "Content-Type: application/json" \
      -H "Authorization: Bearer $user_token" \
      -d '{"query":"query InitHealthcheck { __typename }"}'
  )"

  if [[ "$gql_code" != "200" ]]; then
    fail "Hasura GraphQL check failed with HTTP $gql_code"
  fi

  local typename
  typename="$(jq -r '.data.__typename // empty' /tmp/init_hasura_graphql_check.json)"
  [[ "$typename" == "query_root" ]] || fail "Unexpected GraphQL response in integration check"

  log "Integration check passed"
}

main() {
  require_cmd curl
  require_cmd jq
  require_cmd docker

  [[ -f "$COMPOSE_FILE" ]] || fail "docker-compose.yml not found in $SCRIPT_DIR"
  ensure_env_file

  KEYCLOAK_PUBLIC_URL="$(resolve_setting KEYCLOAK_PUBLIC_URL "http://127.0.0.1:8082")"
  KEYCLOAK_ADMIN_USERNAME="$(resolve_setting KEYCLOAK_ADMIN_USERNAME "admin")"
  KEYCLOAK_ADMIN_PASSWORD="$(resolve_setting KEYCLOAK_ADMIN_PASSWORD "dev-keycloak")"
  KEYCLOAK_REALM="$(resolve_setting KEYCLOAK_REALM "hasura")"
  KEYCLOAK_REALM_FRONTEND_URL="$(resolve_setting KEYCLOAK_REALM_FRONTEND_URL "$KEYCLOAK_PUBLIC_URL")"
  KEYCLOAK_EVENTS_EXPIRATION_SECONDS="$(resolve_setting KEYCLOAK_EVENTS_EXPIRATION_SECONDS "7776000")"
  KEYCLOAK_CLIENT_ID="$(resolve_setting KEYCLOAK_CLIENT_ID "frontend-app")"
  KEYCLOAK_FRONTEND_ORIGIN="$(resolve_setting KEYCLOAK_FRONTEND_ORIGIN "http://localhost:3000")"
  KEYCLOAK_TEST_USERNAME="$(resolve_setting KEYCLOAK_TEST_USERNAME "init-user")"
  KEYCLOAK_TEST_PASSWORD="$(resolve_setting KEYCLOAK_TEST_PASSWORD "")"
  if [[ -z "$KEYCLOAK_TEST_PASSWORD" ]]; then
    KEYCLOAK_TEST_PASSWORD="$(random_secret)"
  fi

  HASURA_API_URL="$(resolve_setting HASURA_API_URL "http://127.0.0.1:8080")"
  HASURA_GRAPHQL_ADMIN_SECRET="$(resolve_setting HASURA_GRAPHQL_ADMIN_SECRET "dev-secret")"
  HASURA_DEFAULT_ROLE="$(resolve_setting HASURA_DEFAULT_ROLE "user")"

  POSTGRES_USER="$(resolve_setting POSTGRES_USER "hasura")"
  POSTGRES_PASSWORD="$(resolve_setting POSTGRES_PASSWORD "")"
  [[ -n "$POSTGRES_PASSWORD" ]] || fail "POSTGRES_PASSWORD is required"
  POSTGRES_DB="$(resolve_setting POSTGRES_DB "app")"
  POSTGRES_METADATA_DB="$(resolve_setting POSTGRES_METADATA_DB "$POSTGRES_DB")"
  POSTGRES_METADATA_USER="$(resolve_setting POSTGRES_METADATA_USER "$POSTGRES_USER")"
  POSTGRES_METADATA_PASSWORD="$(resolve_setting POSTGRES_METADATA_PASSWORD "$POSTGRES_PASSWORD")"
  KEYCLOAK_DB_DATABASE="$(resolve_setting KEYCLOAK_DB_DATABASE "$POSTGRES_DB")"
  KEYCLOAK_DB_USER="$(resolve_setting KEYCLOAK_DB_USER "$POSTGRES_USER")"
  KEYCLOAK_DB_PASSWORD="$(resolve_setting KEYCLOAK_DB_PASSWORD "$POSTGRES_PASSWORD")"

  append_env_if_missing KEYCLOAK_REALM "$KEYCLOAK_REALM"
  append_env_if_missing KEYCLOAK_REALM_FRONTEND_URL "$KEYCLOAK_REALM_FRONTEND_URL"
  append_env_if_missing KEYCLOAK_PUBLIC_URL "$KEYCLOAK_PUBLIC_URL"
  append_env_if_missing KEYCLOAK_CLIENT_ID "$KEYCLOAK_CLIENT_ID"
  append_env_if_missing KEYCLOAK_FRONTEND_ORIGIN "$KEYCLOAK_FRONTEND_ORIGIN"
  append_env_if_missing KEYCLOAK_TEST_USERNAME "$KEYCLOAK_TEST_USERNAME"
  append_env_if_missing KEYCLOAK_TEST_PASSWORD "$KEYCLOAK_TEST_PASSWORD"
  append_env_if_missing HASURA_DEFAULT_ROLE "$HASURA_DEFAULT_ROLE"

  log "Starting infrastructure services"

  docker compose up -d postgres >/dev/null
  wait_postgres_ready 90
  ensure_hasura_metadata_storage
  ensure_keycloak_storage

  docker compose up -d keycloak >/dev/null
  wait_http_ok "Keycloak" "$KEYCLOAK_PUBLIC_URL/realms/master/.well-known/openid-configuration" 90
  ADMIN_TOKEN="$(
    curl -fsS -X POST "$KEYCLOAK_PUBLIC_URL/realms/master/protocol/openid-connect/token" \
      -H "Content-Type: application/x-www-form-urlencoded" \
      -d "grant_type=password" \
      -d "client_id=admin-cli" \
      -d "username=$KEYCLOAK_ADMIN_USERNAME" \
      -d "password=$KEYCLOAK_ADMIN_PASSWORD" \
      | jq -r '.access_token'
  )"
  [[ -n "$ADMIN_TOKEN" && "$ADMIN_TOKEN" != "null" ]] || fail "Cannot get Keycloak admin token"
  log "Keycloak admin token acquired"
  ensure_realm
  upsert_client
  ensure_realm_role
  ensure_default_role_for_new_users
  ensure_hasura_claim_mappers
  ensure_test_user

  log "Starting Hasura API"
  docker compose up -d hasura-api >/dev/null
  wait_http_ok "Hasura" "$HASURA_API_URL/healthz" 90
  check_hasura_jwt_enabled
  run_integration_check

  docker compose up -d hasura-admin >/dev/null

  log "Initialization completed"
  log "Realm: $KEYCLOAK_REALM"
  log "Client: $KEYCLOAK_CLIENT_ID"
  log "Frontend origin: $KEYCLOAK_FRONTEND_ORIGIN"
  log "Realm frontend URL: $KEYCLOAK_REALM_FRONTEND_URL"
}

main "$@"
