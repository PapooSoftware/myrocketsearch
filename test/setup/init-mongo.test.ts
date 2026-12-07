// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  planReaderAccount,
  readerAccountAction,
  readerVerdict,
  refusedCredentials,
  verifyReader,
  type ReaderProbe,
} from "../../src/setup/init-mongo.ts";

const passing: ReaderProbe = {
  read: { ok: true, detail: "message read" },
  write: { denied: true, code: 13 },
  changeStream: { ok: true, detail: "opened" },
};

describe("readerVerdict", () => {
  it("accepts an account that reads, cannot write and opens the change stream", () => {
    const verdict = readerVerdict(passing);

    expect(verdict.ok).toBe(true);
    expect(verdict.lines).toEqual([
      "read: ok (message read)",
      "write refused: ok (code 13)",
      "change stream: ok (opened)",
    ]);
  });

  it("rejects an account whose write was accepted, because it is too powerful", () => {
    // The actual finding: an account with write permission reports no warning,
    // it leaves a probe document behind — and the service would be allowed more
    // than reading.
    const verdict = readerVerdict({ ...passing, write: { denied: false } });

    expect(verdict.ok).toBe(false);
    expect(verdict.lines).toContain(
      "write refused: FAILED (the write was accepted - the account has write access; delete the probe document mrs_verify_write_probe)",
    );
  });

  it("rejects an account that cannot read the message collection", () => {
    const verdict = readerVerdict({ ...passing, read: { ok: false, detail: "not authorized on rocketchat" } });

    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toBe("read: FAILED (not authorized on rocketchat)");
  });

  it("rejects a connection without a change stream, because the indexer needs one", () => {
    const verdict = readerVerdict({ ...passing, changeStream: { ok: false, detail: "not a replica set" } });

    expect(verdict.ok).toBe(false);
    expect(verdict.lines[2]).toBe("change stream: FAILED (not a replica set)");
  });

  it("reports every condition separately, so one failure does not hide the others", () => {
    const verdict = readerVerdict({
      read: { ok: true, detail: "ok" },
      write: { denied: false },
      changeStream: { ok: false, detail: "not a replica set" },
    });

    expect(verdict.lines).toHaveLength(3);
  });

  it("names a probe that did not run as not checked, not as a failure", () => {
    // K-108: "FAILED" is the word for a check that ran and gave a wrong result.
    // A condition that never ran says so, and does not count as passed either.
    const verdict = readerVerdict({});

    expect(verdict.ok).toBe(false);
    expect(verdict.checked).toBe(false);
    expect(verdict.lines.join("\n")).toMatch(/read: not checked \(the probe did not run\)/);
  });

  it("reports a connection that never came about as not checked", () => {
    // The second run reaches MongoDB by the name the installation's network
    // knows; the name does not resolve outside it. Nothing was measured, so
    // there is no verdict about the account (K-108).
    const verdict = readerVerdict({ unreachable: "getaddrinfo EAI_AGAIN mongo" });

    expect(verdict.ok).toBe(false);
    expect(verdict.checked).toBe(false);
    expect(verdict.lines).toEqual([
      "read: not checked (getaddrinfo EAI_AGAIN mongo)",
      "write refused: not checked (getaddrinfo EAI_AGAIN mongo)",
      "change stream: not checked (getaddrinfo EAI_AGAIN mongo)",
    ]);
  });

  it("reads three identical name-resolution failures as a check that did not run", () => {
    // The driver reports the same resolution error on every condition; that is
    // one fact about the reach, not three findings about the account.
    const verdict = readerVerdict({
      read: { ok: false, detail: "getaddrinfo ENOTFOUND mongo" },
      write: { denied: false, detail: "getaddrinfo ENOTFOUND mongo" },
      changeStream: { ok: false, detail: "getaddrinfo ENOTFOUND mongo" },
    });

    expect(verdict.checked).toBe(false);
    expect(verdict.lines.join("\n")).not.toMatch(/FAILED/);
  });

  it("keeps a real finding a finding", () => {
    // One condition that ran and failed makes the other two a statement about
    // the account as well: the connection came about.
    const verdict = readerVerdict({
      read: { ok: false, detail: "not authorized on rocketchat to execute command" },
      write: { denied: false, detail: "not authorized on rocketchat to execute command" },
      changeStream: { ok: false, detail: "not authorized on rocketchat to execute command" },
    });

    expect(verdict.checked).toBe(true);
    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toBe("read: FAILED (not authorized on rocketchat to execute command)");
  });

  it("keeps a refused password a finding, not a reach problem", () => {
    // The driver rejects connect() with "Authentication failed." (code 18) when
    // the host answers. That is the account, and the repair path has to run —
    // reporting it as "not checked" would leave a dead credential in .env.
    const verdict = readerVerdict({
      read: { ok: false, detail: "18 Authentication failed." },
      write: { denied: false, detail: "18 Authentication failed." },
      changeStream: { ok: false, detail: "18 Authentication failed." },
    });

    expect(verdict.checked).toBe(true);
    expect(verdict.lines.join("\n")).toMatch(/read: FAILED \(18 Authentication failed\.\)/);
  });

  it("does not read a failed write as permission to write", () => {
    // An authentication failure while writing says nothing about the rights:
    // reporting it as "write attempt accepted" would send the operator down the
    // wrong track (observed on 05.12.2026, K-099).
    const verdict = readerVerdict({ ...passing, write: { denied: false, code: 18, detail: "18 Authentication failed." } });

    expect(verdict.ok).toBe(false);
    expect(verdict.lines[1]).toBe("write refused: FAILED (the write did not work: 18 Authentication failed.)");
  });
});

describe("refusedCredentials", () => {
  it("reads a server answer as a refusal of the credential", () => {
    expect(refusedCredentials({ code: 18, message: "Authentication failed." })).toBe(true);
    expect(refusedCredentials({ code: 13, message: "not authorized on rocketchat" })).toBe(true);
    expect(refusedCredentials({ message: "bad auth : authentication failed" })).toBe(true);
  });

  it("does not read a reach problem as a refusal", () => {
    // The distinction the check turns on: a network error carries no server code,
    // and a numeric one that is not about credentials (HostUnreachable 6,
    // NetworkTimeout 89) says nothing about the account either.
    expect(refusedCredentials({ code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:1" })).toBe(false);
    expect(refusedCredentials({ message: "getaddrinfo ENOTFOUND mongo" })).toBe(false);
    expect(refusedCredentials({ code: 6, message: "HostUnreachable" })).toBe(false);
    expect(refusedCredentials({ code: 89, message: "connection timed out" })).toBe(false);
  });
});

describe("verifyReader", () => {
  it("reports an address nothing answers on as not checked", async () => {
    // A real driver call against a closed port: the connection never came about,
    // so the probe is `unreachable` and the verdict says so instead of FAILED.
    const probe = await verifyReader("mongodb://127.0.0.1:1/rocketchat?directConnection=true", "rocketchat");

    expect(typeof probe.unreachable).toBe("string");
    expect(readerVerdict(probe).checked).toBe(false);
  });
});

describe("planReaderAccount", () => {
  it("creates an account that does not exist", () => {
    expect(planReaderAccount(undefined, "rocketchat")).toEqual({ kind: "create" });
  });

  it("resets the password of the account this run would have created", () => {
    expect(planReaderAccount([{ role: "read", db: "rocketchat" }], "rocketchat")).toEqual({ kind: "reset" });
  });

  it("refuses to reset an account with other roles, and names them", () => {
    // An account of this name can belong to another application; overwriting its
    // password would only show when that other application fails.
    const plan = planReaderAccount(
      [
        { role: "readWrite", db: "rocketchat" },
        { role: "read", db: "other" },
      ],
      "rocketchat",
    );

    expect(plan).toEqual({ kind: "refuse", roles: "readWrite@rocketchat, read@other" });
  });

  it("refuses an account of the same name on another database", () => {
    expect(planReaderAccount([{ role: "read", db: "other" }], "rocketchat")).toEqual({
      kind: "refuse",
      roles: "read@other",
    });
  });
});

describe("readerAccountAction", () => {
  it("creates a missing account in every run", () => {
    expect(readerAccountAction({ kind: "create" }, { user: "mrs_search", database: "rocketchat", takeOver: false })).toEqual({
      action: "create",
    });
  });

  it("resets an existing reader account only when the run may take it over", () => {
    expect(readerAccountAction({ kind: "reset" }, { user: "mrs_search", database: "rocketchat", takeOver: true })).toEqual({
      action: "reset",
    });
  });

  it("refuses to reset an existing reader account in a run without its credential", () => {
    // A fresh directory knows no password of the account: it belongs to another
    // installation against the same Rocket.Chat, and a new password would lock that
    // one out the next time it connects.
    const result = readerAccountAction({ kind: "reset" }, { user: "mrs_search", database: "rocketchat", takeOver: false });

    expect(result.action).toBe("refuse");
    expect(result.action === "refuse" ? result.message : "").toMatch(/mrs_search already exists on rocketchat/);
    expect(result.action === "refuse" ? result.message : "").toMatch(/--overwrite/);
  });

  it("keeps refusing an account with other roles, even with --overwrite", () => {
    const result = readerAccountAction(
      { kind: "refuse", roles: "readWrite@rocketchat" },
      { user: "mrs_search", database: "rocketchat", takeOver: true },
    );

    expect(result.action).toBe("refuse");
    expect(result.action === "refuse" ? result.message : "").toMatch(/other roles \(readWrite@rocketchat\)/);
  });
});
