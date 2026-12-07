// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The read-only MongoDB account `init` creates and proves (K-099).
 *
 * Three conditions decide whether the account fits the service, and each is
 * checked on its own: it reads, it is refused a write with code 13, and it can
 * open a change stream. The helpers in deploy/scripts do the same for the manual
 * path; the rules live here so that `init` needs no `mongosh` in the image.
 *
 * The administrative credential is used for the two calls that need it (create
 * the account, read the replica set name) and is not kept anywhere afterwards.
 */

import { MongoClient } from "mongodb";
import type { MongoTarget } from "./init.ts";

/** What the three probes found; a missing entry means "not checked". */
export interface ReaderProbe {
  /**
   * Set when no condition could be run at all: the connection itself did not come
   * about (the name does not resolve here, the server does not answer). The text
   * is the reason, and it is not a verdict about the account (K-108).
   */
  unreachable?: string;
  read?: { ok: boolean; detail?: string };
  write?: { denied: boolean; code?: number; detail?: string; note?: string };
  changeStream?: { ok: boolean; detail?: string };
}

export interface ReaderVerdict {
  /** Every condition ran and fits the service. */
  ok: boolean;
  /**
   * False when a condition could not be run. `ok` is then false as well, but it
   * says "unproven", not "wrong": no line carries `FAILED` and the caller may
   * keep the stored value instead of repairing it (K-108).
   */
  checked: boolean;
  /** One line per condition, in the order of the card. */
  lines: string[];
}

/**
 * The reason a probe never measured anything, or `undefined` when it did.
 *
 * A connection that does not come about fails all three conditions with the same
 * text — one fact about the reach, not three findings about the account.
 */
function blockedReason(probe: ReaderProbe): string | undefined {
  if (probe.unreachable !== undefined) return probe.unreachable;
  const details = [probe.read?.detail, probe.write?.detail, probe.changeStream?.detail].filter(
    (detail): detail is string => typeof detail === "string" && detail.length > 0,
  );
  if (details.length !== 3) return undefined;
  return details.every((detail) => /getaddrinfo|EAI_AGAIN|ENOTFOUND|ESERVFAIL|Server selection/i.test(detail))
    ? (details[0] as string)
    : undefined;
}

/** Turns the three probes into lines a person reads and an exit code. */
export function readerVerdict(probe: ReaderProbe): ReaderVerdict {
  const blocked = blockedReason(probe);
  if (blocked !== undefined) {
    // "FAILED" is the word for a check that ran and gave a wrong result. Nothing
    // was measured here, so the line names the reason and reads "not checked".
    return {
      ok: false,
      checked: false,
      lines: [
        `read: not checked (${blocked})`,
        `write refused: not checked (${blocked})`,
        `change stream: not checked (${blocked})`,
      ],
    };
  }

  const lines: string[] = [];
  let ok = true;
  let checked = true;

  if (probe.read === undefined) {
    lines.push("read: not checked (the probe did not run)");
    ok = false;
    checked = false;
  } else if (probe.read.ok) {
    lines.push(`read: ok${probe.read.detail === undefined ? "" : ` (${probe.read.detail})`}`);
  } else {
    lines.push(`read: FAILED (${probe.read.detail ?? "no reason reported"})`);
    ok = false;
  }

  if (probe.write === undefined) {
    lines.push("write refused: not checked (the probe did not run)");
    ok = false;
    checked = false;
  } else if (probe.write.denied) {
    lines.push(`write refused: ok (code ${probe.write.code ?? 13})`);
  } else if (probe.write.detail !== undefined) {
    lines.push(`write refused: FAILED (the write did not work: ${probe.write.detail})`);
    ok = false;
  } else {
    lines.push(
      "write refused: FAILED (the write was accepted - the account has write access; delete the probe document mrs_verify_write_probe)" +
        (probe.write.note === undefined ? "" : ` — ${probe.write.note}`),
    );
    ok = false;
  }

  if (probe.changeStream === undefined) {
    lines.push("change stream: not checked (the probe did not run)");
    ok = false;
    checked = false;
  } else if (probe.changeStream.ok) {
    lines.push(`change stream: ok${probe.changeStream.detail === undefined ? "" : ` (${probe.changeStream.detail})`}`);
  } else {
    lines.push(`change stream: FAILED (${probe.changeStream.detail ?? "no reason reported"})`);
    ok = false;
  }

  return { ok, checked, lines };
}

const CONNECT_TIMEOUT_MS = 5_000;
const PROBE_COLLECTION = "mrs_verify_write_probe";

function messageOf(error: unknown): string {
  const err = error as { code?: number; message?: string };
  const code = typeof err.code === "number" ? `${err.code} ` : "";
  // A connection string in a driver message carries the password, and a remote
  // message may carry control characters; the verdict is printed to a terminal.
  const text = (err.message ?? String(error))
    .replace(/\/\/[^\s]*@/g, "//***@")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return `${code}${text}`.trim();
}

/**
 * Whether the server answered and refused the credential.
 *
 * The driver rejects `connect()` in both cases, and only this tells them apart: a
 * refusal is a finding about the account (and the repair path must run), a reach
 * failure is no statement at all (K-108). A numeric code is not enough on its
 * own — HostUnreachable (6) and NetworkTimeout (89) are reach problems too.
 */
export function refusedCredentials(error: unknown): boolean {
  const err = error as { code?: unknown; message?: unknown };
  if (typeof err.code === "number" && (err.code === 18 || err.code === 13)) return true;
  const message = typeof err.message === "string" ? err.message : "";
  return /authentication failed|not authorized|bad auth|invalid credential/i.test(message);
}

/**
 * Reads, attempts a write and opens a change stream with the given connection
 * string — the same three conditions as deploy/scripts/verify-reader-user.js.
 */
export async function verifyReader(url: string, database: string): Promise<ReaderProbe> {
  // directConnection: the run reaches one node by its address. Following the
  // replica set's member list would ask for the names inside the installation's
  // network, which do not resolve here (deploy/scripts/verify-reader-user.js
  // connects directly for the same reason).
  const client = new MongoClient(url, { serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS, directConnection: true });
  try {
    try {
      await client.connect();
    } catch (error) {
      const detail = messageOf(error);
      if (refusedCredentials(error)) {
        // The server answered and refused the credential: a finding about the
        // account, reported per condition so the repair path runs (K-108).
        return { read: { ok: false, detail }, write: { denied: false, detail }, changeStream: { ok: false, detail } };
      }
      // Nothing answered: the verdict names the reason once per condition and
      // says "not checked", so a run outside the installation's network reports a
      // reach problem, not a broken account (K-108).
      return { unreachable: detail };
    }
    const db = client.db(database);
    const probe: ReaderProbe = {};

    try {
      const message = await db.collection("rocketchat_message").findOne({}, { projection: { _id: 1 } });
      probe.read = { ok: true, detail: message === null ? "collection reachable, no message yet" : "message read" };
    } catch (error) {
      probe.read = { ok: false, detail: messageOf(error) };
    }

    try {
      await db.collection(PROBE_COLLECTION).insertOne({ probe: true });
      // The account may write — which is the finding. Do not leave our document
      // in Rocket.Chat's live database on top of it; a failure of the cleanup is
      // not a finding about the account.
      try {
        await db.collection(PROBE_COLLECTION).deleteOne({ probe: true });
        probe.write = { denied: false };
      } catch (cleanup) {
        probe.write = { denied: false, note: `the probe document could not be removed (${messageOf(cleanup)})` };
      }
    } catch (error) {
      const code = (error as { code?: number }).code;
      const denied = code === 13 || /not authorized/i.test((error as Error).message);
      // Another failure (an authentication error, a closed connection) is not
      // "the account may write" — the line has to say what happened.
      probe.write = {
        denied,
        ...(code === undefined ? {} : { code }),
        ...(denied ? {} : { detail: messageOf(error) }),
      };
    }

    try {
      // tryNext returns null after maxAwaitTimeMS instead of waiting: hasNext
      // blocks without write traffic and close() would wait for the open request.
      const stream = db.watch([], { maxAwaitTimeMS: 1_500 });
      const event = await stream.tryNext();
      await stream.close();
      probe.changeStream = {
        ok: true,
        detail: event === null ? "opened, no event within 1.5 s (expected without write traffic)" : "opened, event received",
      };
    } catch (error) {
      probe.changeStream = { ok: false, detail: messageOf(error) };
    }

    return probe;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export interface CreateReaderResult {
  /** `false` when the account was already there; nothing was changed then. */
  created: boolean;
  /** One line for the summary. */
  line: string;
}

export type ReaderAccountPlan =
  | { kind: "create" }
  | { kind: "reset" }
  | { kind: "refuse"; roles: string };

/**
 * What to do with an account of this name: create it, reset the password of the
 * one this run would have created (exactly `read` on this database), or refuse.
 * Refusing is the case the earlier version got wrong: resetting the password of
 * an account with other roles breaks whatever uses it, silently.
 */
export function planReaderAccount(
  roles: Array<{ role?: unknown; db?: unknown }> | undefined,
  database: string,
): ReaderAccountPlan {
  if (roles === undefined) return { kind: "create" };
  if (roles.length === 1 && roles[0]?.role === "read" && roles[0]?.db === database) return { kind: "reset" };
  const shown = roles.map((entry) => `${String(entry.role)}@${String(entry.db)}`).join(", ") || "no roles";
  return { kind: "refuse", roles: shown };
}

export type ReaderAccountAction = { action: "create" } | { action: "reset" } | { action: "refuse"; message: string };

/**
 * Whether this run may act on the account it found. A reset needs `takeOver`: the
 * run holds the account's credential (its own `.env` names it) or `--overwrite`
 * says so. A run in a fresh directory knows no password of an existing account —
 * another installation against the same Rocket.Chat uses it, and a new password
 * would lock that one out the next time it connects.
 */
export function readerAccountAction(
  plan: ReaderAccountPlan,
  options: { user: string; database: string; takeOver: boolean },
): ReaderAccountAction {
  if (plan.kind === "create") return { action: "create" };
  if (plan.kind === "refuse") {
    return {
      action: "refuse",
      message:
        `the account ${options.user} already exists on ${options.database} with other roles (${plan.roles}). ` +
        "This run does not change an account it did not create; rename or remove it, or point init at another user.",
    };
  }
  if (options.takeOver) return { action: "reset" };
  return {
    action: "refuse",
    message:
      `the read-only account ${options.user} already exists on ${options.database}, and this directory holds no ` +
      "credential for it: another MyRocketSearch installation against this Rocket.Chat probably uses it, and a new " +
      "password would lock that installation out. Run init in that installation's directory instead, or pass " +
      "--overwrite to give the account a new password here (the other installation then needs init again). Nothing was written.",
  };
}

/**
 * Creates the account with exactly the `read` role on the message database.
 *
 * An existing account of ours (the single `read` role on this database, which is
 * what this run creates) gets the newly generated password only when the run may
 * take it over (see readerAccountAction), because its old one cannot be read back.
 * Anything else — an account with other roles, or with the same name on another
 * database — is left alone and stops the run: resetting a credential this run did
 * not create would break whatever uses it, silently.
 */
export async function createReaderUser(options: {
  adminUrl: string;
  database: string;
  user: string;
  password: string;
  takeOver?: boolean;
}): Promise<CreateReaderResult> {
  const decide = (plan: ReaderAccountPlan): ReaderAccountAction =>
    readerAccountAction(plan, { user: options.user, database: options.database, takeOver: options.takeOver === true });
  // One node, by its address: the member list names the hosts as they resolve
  // inside the installation's network (see verifyReader).
  const client = new MongoClient(options.adminUrl, { serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS, directConnection: true });
  try {
    await client.connect();
    const db = client.db(options.database);
    const action = decide(planReaderAccount(await rolesOf(client, options.database, options.user), options.database));
    if (action.action === "refuse") throw new Error(action.message);
    if (action.action === "reset") {
      await db.command({ updateUser: options.user, pwd: options.password });
      return {
        created: false,
        line: `read-only account ${options.user} already existed - password reset to the generated value`,
      };
    }
    try {
      await db.command({
        createUser: options.user,
        pwd: options.password,
        roles: [{ role: "read", db: options.database }],
      });
      return { created: true, line: `read-only account ${options.user} created (role read on ${options.database})` };
    } catch (error) {
      if ((error as { code?: number }).code === 51003) {
        // Created between the check and the call: the same rule applies.
        const late = decide(planReaderAccount(await rolesOf(client, options.database, options.user), options.database));
        if (late.action !== "reset") {
          throw new Error(
            late.action === "refuse"
              ? late.message
              : `the account ${options.user} appeared while init was running, with roles this run does not manage`,
          );
        }
        await db.command({ updateUser: options.user, pwd: options.password });
        return { created: false, line: `read-only account ${options.user} already existed - password reset to the generated value` };
      }
      throw new Error(`creating the read-only account failed: ${messageOf(error)}`);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** The roles of the account, or `undefined` when it does not exist. */
async function rolesOf(
  client: MongoClient,
  database: string,
  user: string,
): Promise<Array<{ role?: unknown; db?: unknown }> | undefined> {
  try {
    const info = (await client.db(database).command({ usersInfo: { user, db: database } })) as {
      users?: Array<{ roles?: Array<{ role?: unknown; db?: unknown }> }>;
    };
    const users = info.users ?? [];
    return users.length === 0 ? undefined : (users[0]?.roles ?? []);
  } catch (error) {
    // Only "no such user" is an answer. Anything else (a missing privilege, a
    // broken connection) must not be mistaken for "does not exist": the next
    // step would then report a misleading "account appeared while init was
    // running".
    if ((error as { code?: number }).code === 11) return undefined;
    throw new Error(`the roles of ${user} could not be read: ${messageOf(error)}`);
  }
}

/**
 * The replica set name the installation actually runs, from `rs.status()`. The
 * connection string of the Rocket.Chat container names it as well, but the run
 * has the administrative credential at that moment and the server's answer is
 * the one that decides whether a change stream can open at all.
 */
export async function replicaSetName(adminUrl: string): Promise<string | undefined> {
  const client = new MongoClient(adminUrl, { serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS, directConnection: true });
  try {
    await client.connect();
    const status = (await client.db("admin").command({ replSetGetStatus: 1 })) as { set?: unknown };
    return typeof status.set === "string" ? status.set : undefined;
  } catch {
    // No replica set: the change stream probe reports the consequence, and a
    // guessed name in the connection string would hide it.
    return undefined;
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** The administrative connection string, built from account, password and target. */
export function adminUrlFor(options: { target: MongoTarget; user: string; password: string; host?: string }): string {
  const host = options.host ?? options.target.host;
  const authSource = options.target.authSource ?? "admin";
  const credentials = `${encodeURIComponent(options.user)}:${encodeURIComponent(options.password)}`;
  return `mongodb://${credentials}@${host}:${options.target.port}/?authSource=${authSource}`;
}
