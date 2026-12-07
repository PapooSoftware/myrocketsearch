// SPDX-License-Identifier: AGPL-3.0-only

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultReportPath, evaluateFields, pick, renderMarkdown, type CompatReport } from "../../scripts/compat-check.ts";

describe("defaultReportPath", () => {
  it("keeps the generated reports out of the published documentation", () => {
    // docs/compat/ is forbidden by the documentation invariants; the reports are
    // working material and live under the project's own directory.
    const path = defaultReportPath(new Date("2026-12-07T09:30:56.170Z"));

    expect(path).toBe(join("own", "reports", "compat", "berichte", "2026-12-07.md"));
    expect(path.startsWith(`docs${join("/")}`)).toBe(false);
  });
});

describe("evaluateFields", () => {
  it("reports a required field that appears in no document as a finding", () => {
    const results = evaluateFields([{ _id: "a" }, { _id: "b" }], ["_id", "roles"]);

    expect(results.find((entry) => entry.title === "Field _id")?.state).toBe("ok");
    expect(results.find((entry) => entry.title === "Field roles")?.state).toBe("missing");
    expect(results.find((entry) => entry.title === "Field roles")?.detail).toContain("0 of 2");
  });

  it("reports a field that only occurs in a special state as skipped", () => {
    // blocker/blocked only appear in a document for a block. When they are
    // missing, that is not a finding against the instance but an unobserved case.
    const results = evaluateFields([{ rid: "r1", t: "c" }], ["blocker", "blocked"], { optional: true });

    expect(results.map((entry) => entry.state)).toEqual(["skipped", "skipped"]);
  });

  it("reports nothing as a finding on an empty result", () => {
    // `subscriptions.get` returns the subscriptions of the requesting person; an
    // administrator account is often in no room. Then nothing is observable —
    // that is not a finding against the instance (measured 03.12.2026 on the test system).
    const results = evaluateFields([], ["u._id", "rid", "t"]);

    expect(results.map((entry) => entry.state)).toEqual(["skipped", "skipped", "skipped"]);
    expect(results[0]?.detail).toContain("no documents read");
  });

  it("reports a field behind a dot path", () => {
    expect(pick({ u: { _id: "u-1" } }, "u._id")).toBe("u-1");
    expect(pick({ u: null }, "u._id")).toBeUndefined();
  });
});

describe("renderMarkdown", () => {
  it("names every assumption with state and finding", () => {
    const report: CompatReport = {
      url: "http://127.0.0.1:8190",
      checkedAt: "2026-12-03T10:00:00.000Z",
      version: "8.9.0",
      ok: false,
      results: [
        // The ids are the machine contract of scripts/compat-check.ts (K-101b,
        // "einstellung.*" and "dom.*"): they appear in every stored report and in
        // docs/compatibility.md, so they stay as the source writes them.
        { id: "einstellung.Layout_Home_Body", group: "settings", title: "Setting Layout_Home_Body present", state: "ok", detail: "GET answers 200" },
        { id: "dom.kopfsuche", group: "ui", title: 'Header search field [role="search"]', state: "skipped", detail: "not present — the floating button carries the search" },
      ],
    };

    const markdown = renderMarkdown(report);

    expect(markdown).toContain("# Compatibility check 2026-12-03");
    expect(markdown).toContain("Instance: http://127.0.0.1:8190");
    expect(markdown).toContain("Version: 8.9.0");
    // The header names the assumptions that were not observed: writing "all
    // confirmed" while five items are skipped would be a clearance the
    // artefact does not cover (finding of the cold review).
    expect(markdown).toContain("1 assumption not observable");
    expect(markdown).toContain("| settings | Setting Layout_Home_Body present | ok |");
    expect(markdown).toContain("| ui |");
  });
});
