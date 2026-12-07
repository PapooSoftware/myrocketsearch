// SPDX-License-Identifier: AGPL-3.0-only
//
// Verifies the search service's reading MongoDB user (K-016, point L5).
//
//   read -rs MRS_MONGO_PASSWORD && export MRS_MONGO_PASSWORD
//   mongosh "${MRS_MONGO_HOST:-127.0.0.1:27017}" --quiet --file deploy/scripts/verify-reader-user.js
//
// The script reads MRS_MONGO_HOST (only at start), MRS_MONGO_USER (default
// mrs_search), MRS_MONGO_PASSWORD (required) and RCSEARCH_MONGO_DB (default
// rocketchat). The login happens in the script through auth(), so the password
// does not appear in a connection string in the process list.
//
// Three conditions, each reported separately:
//   1. Reading: read a message (findOne on rocketchat_message).
//   2. Read only: a write attempt is rejected with a permission error (code 13).
//      If it succeeds, the user is too powerful — then exactly this one probe
//      document stays in the mrs_verify_write_probe collection and has to be
//      deleted by an admin account.
//   3. Change streams: db.watch() can be opened and returns no permission
//      error. The indexer needs that (src/index/stream.ts: db.watch).
//      Without a new message no event arrives; the wait is 1.5 seconds,
//      and "no event" counts as success — only an error does not.
//
// Exit 0 only if all three conditions hold. The result is the acceptance for
// docs/install.md step 3.

const dbName = process.env.RCSEARCH_MONGO_DB || "rocketchat";
const user = process.env.MRS_MONGO_USER || "mrs_search";
const password = process.env.MRS_MONGO_PASSWORD || "";
const target = db.getSiblingDB(dbName);
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  print(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
}

try {
  target.auth(user, password);
} catch (error) {
  check("login", false, `${error.message}`);
}

// 1. Reading
try {
  const message = target.getCollection("rocketchat_message").findOne({}, { _id: 1 });
  check("reading", true, message ? "message read" : "collection reachable, no message present");
} catch (error) {
  check("reading", false, `${error.code || ""} ${error.message}`.trim());
}

// 2. No write permission
try {
  target.getCollection("mrs_verify_write_probe").insertOne({ probe: true });
  check(
    "read only",
    false,
    "write attempt was ACCEPTED — the user has write permission; delete the probe document in mrs_verify_write_probe",
  );
} catch (error) {
  const denied = error.code === 13 || /not authorized/i.test(error.message || "");
  check("read only", denied, `${error.code || ""} ${error.message}`.trim());
}

// 3. Open a change stream
(async () => {
  try {
    // tryNext returns null after maxAwaitTimeMS instead of waiting. hasNext
    // blocks without write traffic indefinitely, and a closing close() then
    // waits for the open request — the check would hang.
    const stream = target.watch([], { maxAwaitTimeMS: 1500 });
    const event = await stream.tryNext();
    check(
      "change stream",
      true,
      event ? "open, event received" : "open, no event in 1.5 s (expected without write traffic)",
    );
  } catch (error) {
    check("change stream", false, `${error.code || ""} ${error.message}`.trim());
  }

  const failed = results.filter((result) => !result.ok);
  print("");
  print(failed.length === 0 ? "Result: the user is suitable for the search service." : `Result: ${failed.length} condition(s) violated.`);
  quit(failed.length === 0 ? 0 : 1);
})();
