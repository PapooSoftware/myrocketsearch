#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Fresh test for K-011: builds the environment from deploy/smoke/compose.yml,
# sets it up following docs/install.md, checks login, search and a filter
# and cleans up again.
#
#   bash deploy/smoke/run.sh up       # start the stack (build image, the first index builds itself)
#   bash deploy/smoke/run.sh init     # replica set, accounts, test messages, index
#   bash deploy/smoke/run.sh verify   # status, pages, search, one filter, change stream
#   bash deploy/smoke/run.sh down     # remove everything and check that nothing is left
#   bash deploy/smoke/run.sh all      # up, init, verify
#
# Its own compose project mrs-smoke, its own ports (13000, 18080), accounts mrs-*,
# addresses on mrs.invalid. No real data is touched and no foreign containers
# are handled.
#
# Passwords are NOT in the repository: this script creates them on the first
# run and stores them in .yesmem/tmp/mrs-smoke-secrets.env (gitignored, mode
# 600). A clean run deletes that file together with the compose project
# (down -v).

set -euo pipefail

cd "$(dirname "$0")/../.."
ROOT="$(pwd)"
# Own analyzer resources per run: the fresh test checks that the word list
# appears on the first start (K-100). The repository's directory therefore
# stays untouched.
export MRS_RESOURCES_DIR="$ROOT/.yesmem/tmp/smoke-resources"
COMPOSE=(docker compose -p mrs-smoke -f deploy/smoke/compose.yml)

SEARCH="http://127.0.0.1:18080/rc-search"
RC="http://127.0.0.1:13000"
RC_ADMIN_USER="mrs-admin"
RC_USER="mrs-leser"
CHANNEL="mrs-smoke-kanal"
MONGO_ADMIN_USER="mrs-admin"
MONGO_READER_USER="mrs_search"
SECRETS_FILE=".yesmem/tmp/mrs-smoke-secrets.env"

ADMIN_ID=""; ADMIN_TOKEN=""; CHANNEL_ID=""
USER_ID=""; USER_TOKEN=""

step() { printf '\n=== %s ===\n' "$*"; }
die() { echo "FAIL: $*" >&2; exit 1; }

# Creates passwords and a service key on the first run and reads them from the
# same file afterwards: up, init and verify run as separate processes.
load_secrets() {
  mkdir -p .yesmem/tmp
  if [ ! -f "$SECRETS_FILE" ]; then
    local hex
    hex="$(openssl rand -hex 16)"
    # umask 077: the file is readable only by its owner from the first byte.
    ( umask 077
    {
      echo "MRS_MONGO_ADMIN_PASS='MRS-Aa1!${hex}ma'"
      echo "MRS_RC_ADMIN_PASS='MRS-Aa1!${hex}rc'"
      echo "MRS_USER_PASS='MRS-Aa1!${hex}us'"
      echo "MRS_READER_PASS='MRS-Aa1!${hex}rd'"
      echo "MRS_OS_PASS='MRS-Aa1!${hex}os'"
      echo "MRS_SEARCH_SECRET='$(openssl rand -base64 48 | tr -d '\n')'"
    } > "$SECRETS_FILE" )
    chmod 600 "$SECRETS_FILE"
    echo "Passwords for the fresh test created: $SECRETS_FILE"
  fi
  # shellcheck disable=SC1090
  . "$SECRETS_FILE"
  export MRS_MONGO_ADMIN_PASS MRS_RC_ADMIN_PASS MRS_USER_PASS MRS_READER_PASS MRS_OS_PASS MRS_SEARCH_SECRET
}

wait_for() { # wait_for <url> <seconds> <name>
  local url="$1" limit="${2:-120}" name="$3" waited=0
  while ! curl -fsS -o /dev/null "$url"; do
    [ "$waited" -ge "$limit" ] && die "$name does not answer within ${limit}s ($url)"
    sleep 5; waited=$((waited + 5))
  done
  echo "ok: $name reachable after ${waited}s"
}

wait_healthy() { # wait_healthy <container> <seconds>
  local name="$1" limit="${2:-120}" waited=0 state=""
  while :; do
    state="$(docker inspect --format '{{.State.Health.Status}}' "$name" 2>/dev/null || echo missing)"
    [ "$state" = "healthy" ] && { echo "ok: $name healthy after ${waited}s"; return 0; }
    [ "$waited" -ge "$limit" ] && die "$name did not become healthy within ${limit}s (state: $state)"
    sleep 3; waited=$((waited + 3))
  done
}

# Logs an account in to Rocket.Chat; sets LOGIN_ID and LOGIN_TOKEN.
login() { # login <user> <pass>
  local body
  # The body goes through stdin: a password in arguments shows up in the process list.
  body="$(printf '{"user":"%s","password":"%s"}' "$1" "$2" |
    curl -fsS -H 'content-type: application/json' --data-binary @- "$RC/api/v1/login")" ||
    die "login of $1 failed"
  # The response carries the session token; it also goes through stdin, not
  # as an argument to node.
  LOGIN_ID="$(printf '%s' "$body" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).data.userId))')"
  LOGIN_TOKEN="$(printf '%s' "$body" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).data.authToken))')"
}

# Calls the Rocket.Chat API as the admin account.
rc() { # rc <method> <path> <body-json>
  # The body goes through stdin (passwords in users.update do not belong in the
  # process list).
  printf '%s' "${3:-{\}}" |
    curl -fsS -X "$1" -H 'content-type: application/json' \
      -H "X-User-Id: $ADMIN_ID" -H "X-Auth-Token: $ADMIN_TOKEN" \
      --data-binary @- "$RC$2"
}

post() { # post <text> -> message in the test channel
  rc POST /api/v1/chat.postMessage "{\"roomId\":\"$CHANNEL_ID\",\"text\":\"$1\"}" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(j.message._id)})'
}

search_count() { # search_count <query-string json> -> number of hits
  # Since 2.0.0 the filters travel in a POST body; a GET answers 405 (no search
  # term in an address, DSFA review).
  curl -fsS -X POST -H "content-type: application/json" -H "X-User-Id: $USER_ID" -H "X-Auth-Token: $USER_TOKEN" \
    -d "$1" "$SEARCH/api/search" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String(j.total ?? j.hits?.total ?? "?"))})'
}

# --------------------------------------------------------------------- up
cmd_up() {
  load_secrets

  step "Check memory"
  free -g
  local available
  available="$(LC_ALL=C free -g | awk '/^Mem:/{print $7}')"
  [ -n "$available" ] || die "free memory could not be read (output of free -g unknown)"
  [ "$available" -ge 4 ] || die "only ${available} GB available — the fresh test needs at least 4 GB"

  step "Build the image"
  # Without --build `compose up` takes an existing image: the fresh test would
  # otherwise check yesterday's state. Measured on 03.12.2026 (K-037): the
  # rc-search-setup service ran with an image without the subcommand and ended with 2.
  "${COMPOSE[@]}" build rc-search

  step "Word list and analyzer resources (empty, created on start)"
  # Only empty it with the stack stopped: if OpenSearch already runs, it holds
  # the old inode of the directory and would read a file that no longer exists
  # after the deletion. `up` alone therefore has to build on the existing state.
  if docker ps --format '{{.Names}}' | grep -q '^mrs-smoke-'; then
    echo "Stack is running: the word list stays, the check run then does nothing"
  else
    rm -rf "$MRS_RESOURCES_DIR"
  fi
  mkdir -p "$MRS_RESOURCES_DIR/de"

  # MongoDB alone first: Rocket.Chat aborts on start as long as the replica set
  # is not initialized and its database account is missing ("Topology is
  # closed" when creating the indexes).
  step "Start MongoDB"
  "${COMPOSE[@]}" up -d mongo
  wait_healthy mrs-smoke-mongo 120

  step "Initialize the replica set"
  # Idempotent: if the set is already initialized, the call answers with
  # "already initialized" or — if an account already exists — with
  # "requires authentication". Both are fine.
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval '
    try {
      rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "mongo:27017" }] });
      print("Replica set rs0 initialized");
    } catch (e) {
      print("Replica set already initialized (" + (e.code || "") + " " + e.message + ")");
    }
  '

  step "Create the MongoDB admin account (localhost exception in the container)"
  # Under the localhost exception only creating the FIRST account is allowed,
  # not looking up whether one already exists (usersInfo answers "not
  # authorized"). So create blindly and catch the two duplicate cases:
  # account exists (51003) and login already required (13).
  # The password goes through the environment of the call and `-e PW` without
  # a value: then it is in neither docker's process list nor this one's.
  PW="$MRS_MONGO_ADMIN_PASS" "${COMPOSE[@]}" exec -T -e PW mongo mongosh --quiet --eval '
    const admin = db.getSiblingDB("admin");
    try {
      admin.createUser({ user: "mrs-admin", pwd: process.env.PW, roles: [{ role: "root", db: "admin" }] });
      print("mrs-admin created with role root");
    } catch (e) {
      if (e.code === 51003 || e.code === 13 || /requires authentication|not authorized/i.test(e.message)) {
        print("mrs-admin already exists");
        quit(0);
      }
      throw e;
    }
  '

  step "Create the reading user (docs/install.md, step 3)"
  MONGO_ADMIN_PASSWORD="$MRS_MONGO_ADMIN_PASS" READER_PASSWORD="$MRS_READER_PASS" \
  "${COMPOSE[@]}" exec -T \
    -e MONGO_HOST="127.0.0.1:27017" -e MONGO_ADMIN_USER="$MONGO_ADMIN_USER" \
    -e MONGO_ADMIN_PASSWORD \
    -e READER_PASSWORD -e RCSEARCH_MONGO_DB=rocketchat -e MRS_READER_USER="$MONGO_READER_USER" \
    mongo bash -s < deploy/scripts/create-reader-user.sh

  step "Verify the reading user: read, no write, change stream"
  docker cp deploy/scripts/verify-reader-user.js mrs-smoke-mongo:/tmp/verify-reader-user.js >/dev/null
  MRS_MONGO_PASSWORD="$MRS_READER_PASS" "${COMPOSE[@]}" exec -T -e RCSEARCH_MONGO_DB=rocketchat \
    -e MRS_MONGO_USER="$MONGO_READER_USER" -e MRS_MONGO_PASSWORD \
    mongo mongosh 127.0.0.1:27017 --quiet --file /tmp/verify-reader-user.js

  step "Start the stack"
  "${COMPOSE[@]}" up -d
  wait_for "$RC/api/info" 300 "Rocket.Chat"
  wait_for "$SEARCH/healthz" 240 "search service"

  step "First index: the indexer builds it itself (K-100)"
  # No `rebuild` by hand: the run only counts if the alias and the index come
  # from the indexer. The inventory is still empty here — `init` creates the
  # messages and the stream writes them in afterwards.
  local waited=0 alias state
  while :; do
    state="$("${COMPOSE[@]}" exec -T rc-search node src/cli/rcsearch.ts status --json 2>/dev/null || echo '{}')"
    alias="$(printf '%s' "$state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).index ?? ""))}catch{process.stdout.write("")}})')"
    [ -n "$alias" ] && break
    [ "$waited" -ge 300 ] && die "the first index was not up after ${waited}s (alias: ${alias:-none})"
    sleep 5; waited=$((waited + 5))
  done
  "${COMPOSE[@]}" logs rc-search-indexer 2>&1 | grep -q "First index .* built" ||
    die "the indexer reports no build of its own (expected: 'First index ... built')"
  echo "ok: first index $alias after ${waited}s, built by the indexer, without rebuild by hand"
  test -s "$MRS_RESOURCES_DIR/de/de_DE.words" ||
    die "the word list is missing after the start ($MRS_RESOURCES_DIR/de/de_DE.words)"
  echo "ok: word list created on start ($(wc -l < "$MRS_RESOURCES_DIR/de/de_DE.words") lines)"
}

# ------------------------------------------------------------------- init
cmd_init() {
  load_secrets

  step "Create the account and the channel for the search"
  login "$RC_ADMIN_USER" "$MRS_RC_ADMIN_PASS"
  ADMIN_ID="$LOGIN_ID"; ADMIN_TOKEN="$LOGIN_TOKEN"
  local created
  if ! created="$(rc POST /api/v1/channels.create "{\"name\":\"$CHANNEL\"}")"; then
    # A second run finds the channel already there.
    created="$(rc GET "/api/v1/channels.info?roomName=$CHANNEL")" ||
      die "channel $CHANNEL could neither be created nor found"
    echo "Note: channel $CHANNEL already exists"
  fi
  CHANNEL_ID="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.channel._id)' "$created")"
  echo "Channel $CHANNEL: $CHANNEL_ID"

  if ! rc POST /api/v1/users.create \
      "{\"username\":\"$RC_USER\",\"name\":\"$RC_USER\",\"password\":\"$MRS_USER_PASS\",\"email\":\"$RC_USER@mrs.invalid\",\"roles\":[\"user\"],\"verified\":false,\"requirePasswordChange\":false}" >/dev/null; then
    # A second run finds the account already there; the password comes from the
    # current secrets file and has to match it.
    local uid
    uid="$(rc GET "/api/v1/users.info?username=$RC_USER" |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).user._id))')" ||
      die "account $RC_USER could not be determined"
    rc POST /api/v1/users.update "{\"userId\":\"$uid\",\"data\":{\"password\":\"$MRS_USER_PASS\"}}" >/dev/null ||
      die "the password of $RC_USER could not be set"
    echo "Note: account $RC_USER already existed, password set to the current value"
  fi
  if ! rc POST /api/v1/channels.invite "{\"roomId\":\"$CHANNEL_ID\",\"username\":\"$RC_USER\"}" >/dev/null 2>&1; then
    echo "Note: $RC_USER is already a member of $CHANNEL"
  fi
  echo "ok: $RC_USER is a member of $CHANNEL"

  step "Create the test messages"
  post "Invoice October: the invoice for October is available." >/dev/null
  post "Project report: the report names the invoice and October." >/dev/null
  post "Vacation planning for December." >/dev/null
  post "Maintenance on the server: no downtime planned." >/dev/null
  post "Invoice November: still open." >/dev/null
  echo "ok: five messages"

  step "Setup: set the three settings in Rocket.Chat (K-037)"
  # Without this run the search service would not have started at all
  # (depends_on service_completed_successfully); here the run is repeated
  # explicitly. A second run sets nothing more — that is the "idempotent" promise.
  local setup_out
  setup_out="$("${COMPOSE[@]}" run --rm rc-search-setup 2>&1)"
  printf '%s\n' "$setup_out"
  printf '%s\n' "$setup_out" | grep -q "0 setting(s) set" ||
    die "the second setup run wrote again (expected: 0 set): $setup_out"
  echo "ok: setup is repeatable (0 changes in the second run)"
  for id in Custom_Script_Logged_In Layout_Home_Body Layout_Home_Custom_Block_Visible; do
    rc GET "/api/v1/settings/$id" >/dev/null ||
      die "setting $id is not readable after the setup"
  done
  if rc GET /api/v1/settings/Layout_Home_Body |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(JSON.parse(s).value.includes("rc-search-root")?0:1))'; then
    echo "ok: the anchor is in Layout_Home_Body"
  else
    die "Layout_Home_Body does not carry the anchor #rc-search-root"
  fi

  step "Index: already up, the stream writes the messages in (K-100)"
  # The build ran on start (cmd_up); here only the inventory is added. A
  # `rebuild` at this point would hide exactly what the test shows.
  local waited=0 documents
  while :; do
    documents="$("${COMPOSE[@]}" exec -T rc-search node src/cli/rcsearch.ts status --json 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).documents ?? -1))}catch{process.stdout.write("-1")}})')"
    [ "$documents" -gt 0 ] && break
    [ "$waited" -ge 120 ] && die "no message in the index after ${waited}s (documents: $documents)"
    sleep 3; waited=$((waited + 3))
  done
  echo "ok: $documents documents in the index, without rebuild"
  "${COMPOSE[@]}" exec -T rc-search node src/cli/rcsearch.ts status
}

# ----------------------------------------------------------------- verify
cmd_verify() {
  load_secrets

  step "Service status"
  curl -fsS "$SEARCH/healthz"; echo

  step "Loader and interface"
  curl -fsS -o /dev/null -w "loader.js: %{http_code} (%{size_download} Bytes)\n" "$SEARCH/static/loader.js"
  curl -fsS -o /dev/null -w "app/: %{http_code} (%{size_download} Bytes)\n" "$SEARCH/app/"

  step "Login as $RC_USER and search"
  login "$RC_USER" "$MRS_USER_PASS"
  USER_ID="$LOGIN_ID"; USER_TOKEN="$LOGIN_TOKEN"

  # Determine the channel id: verify runs as its own process, init did not
  # leave it behind.
  login "$RC_ADMIN_USER" "$MRS_RC_ADMIN_PASS"
  ADMIN_ID="$LOGIN_ID"; ADMIN_TOKEN="$LOGIN_TOKEN"
  CHANNEL_ID="$(rc GET "/api/v1/channels.info?roomName=$CHANNEL" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).channel._id))')" ||
    die "channel $CHANNEL not found"
  echo "Channel $CHANNEL: $CHANNEL_ID"

  local total in_room old only_attachment
  total="$(search_count '{"q":"Invoice"}')"
  in_room="$(search_count "{\"q\":\"Invoice\",\"rooms\":\"$CHANNEL_ID\"}")"
  old="$(search_count '{"q":"Invoice","before":"2020-01-01"}')"
  only_attachment="$(search_count '{"q":"Invoice","has":"file"}')"
  echo "q=Invoice                        -> $total hits"
  echo "q=Invoice&rooms=<channel>        -> $in_room hits"
  echo "q=Invoice&before=2020-01-01      -> $old hits"
  echo "q=Invoice&has=file               -> $only_attachment hits"

  step "Change stream: a new message appears in the index without a rebuild"
  local before_count after_count waited=0
  before_count="$in_room"
  # The admin account writes the new message: verify runs as its own process
  # and no longer has its login.
  login "$RC_ADMIN_USER" "$MRS_RC_ADMIN_PASS"
  ADMIN_ID="$LOGIN_ID"; ADMIN_TOKEN="$LOGIN_TOKEN"
  # Only when the indexer really hangs on the stream is the message a probe for
  # the change stream. Before that it would have skipped it on start (it begins
  # at the moment of its start, see docs/install.md).
  local waited_stream=0
  while ! docker logs mrs-smoke-search-indexer 2>&1 | grep -q "Change stream on"; do
    [ "$waited_stream" -ge 60 ] && die "the indexer opened no change stream after 60 s"
    sleep 3; waited_stream=$((waited_stream + 3))
  done
  echo "ok: the indexer hangs on the change stream (after ${waited_stream}s)"
  post "Invoice December: the change stream has seen this message." >/dev/null
  while :; do
    after_count="$(search_count "{\"q\":\"Invoice\",\"rooms\":\"$CHANNEL_ID\"}")"
    [ "$after_count" -gt "$before_count" ] && break
    [ "$waited" -ge 45 ] && die "new message not in the index after 45 s (still $after_count hits)"
    sleep 3; waited=$((waited + 3))
  done
  echo "ok: new message in the index after ${waited}s ($before_count -> $after_count hits)"

  step "Self-check of the service (K-037, docs/operations.md)"
  # The report comes as JSON; it is evaluated here so that a red check stands in
  # the log with name and hint (and not just an exit code).
  "${COMPOSE[@]}" exec -T rc-search node src/cli/rcsearch.ts doctor --json > .yesmem/tmp/mrs-smoke-doctor.json 2>/dev/null || true
  node -e '
    const fs = require("node:fs");
    const report = JSON.parse(fs.readFileSync(".yesmem/tmp/mrs-smoke-doctor.json", "utf8"));
    const checks = report.checks || [];
    if (checks.length !== 16) { console.error(`report has ${checks.length} instead of 16 checks`); process.exit(1); }
    const red = checks.filter((check) => !check.ok);
    if (red.length > 0) {
      console.error("red checks: " + red.map((check) => `${check.id} (${check.hint})`).join("; "));
      process.exit(1);
    }
    console.log("ok: 16 checks green");
  '

  step "Result"
  if [ "$total" -gt 0 ] && [ "$in_room" -gt 0 ] && [ "$old" = "0" ] && [ "$only_attachment" = "0" ]; then
    echo "Fresh test passed: login, search, room filter, time filter and change stream work."
  else
    die "expectation not met (total=$total room=$in_room timefilter=$old attachment=$only_attachment)"
  fi
}

# ------------------------------------------------------------------- down
cmd_down() {
  load_secrets
  step "Remove the stack"
  "${COMPOSE[@]}" down -v --remove-orphans
  rm -f "$SECRETS_FILE"
  step "Check that nothing is left"
  echo "Containers:"; docker ps -a --filter name=mrs-smoke --format '  {{.Names}}'
  echo "Volumes:";   docker volume ls --filter name=mrs-smoke --format '  {{.Name}}'
  echo "Networks:";  docker network ls --filter name=mrs-smoke --format '  {{.Name}}'
  echo "(Empty lists mean: nothing left.)"
}

case "${1:-all}" in
  up) cmd_up ;;
  init) cmd_init ;;
  verify) cmd_verify ;;
  down) cmd_down ;;
  all) cmd_up; cmd_init; cmd_verify ;;
  *) echo "unknown: $1 — up|init|verify|down|all" >&2; exit 2 ;;
esac
