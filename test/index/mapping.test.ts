// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { codeTokenFieldsMapped, fileIdFieldMapped, mentionFieldsMapped, roomFieldsMapped } from "../../src/index/mapping.ts";
import type { Client } from "@opensearch-project/opensearch";

/** Only the one method the check needs; the rest stays empty. */
function clientWith(mapping: unknown): Client {
  return { indices: { getMapping: async () => ({ body: mapping }) } } as unknown as Client;
}

function propertiesOf(properties: Record<string, unknown>, index = "rcsearch-messages-v7"): unknown {
  return { [index]: { mappings: { properties } } };
}

describe("roomFieldsMapped (K-047)", () => {
  it("recognizes an index with both room fields on the German analyzer", async () => {
    const client = clientWith(
      propertiesOf({ room_topic: { type: "text", analyzer: "de" }, room_description: { type: "text", analyzer: "de" } }),
    );
    expect(await roomFieldsMapped(client, "rcsearch-messages-v7")).toBe(true);
  });

  it("rejects an index without the fields", async () => {
    // An index from before K-047 gets the fields dynamically on the first write
    // and thus without the stem form — the content would only be findable
    // literally, without anyone noticing.
    expect(await roomFieldsMapped(clientWith(propertiesOf({ room_name: { type: "keyword" } })), "rcsearch-messages-v7")).toBe(false);
  });

  it("rejects a dynamically created field without an analyzer", async () => {
    const client = clientWith(
      propertiesOf({ room_topic: { type: "text" }, room_description: { type: "text", analyzer: "de" } }),
    );
    expect(await roomFieldsMapped(client, "rcsearch-messages-v7")).toBe(false);
  });

  it("reports 'unknown' instead of throwing when the query fails", async () => {
    // A network or permission error while reading the mapping says nothing
    // about the fields. A `false` at this point would trigger the "rebuild
    // needed" message without anyone having looked into it.
    const client = {
      indices: {
        getMapping: async () => {
          throw new Error("node gone");
        },
      },
    } as unknown as Client;
    expect(await roomFieldsMapped(client, "rcsearch-messages-v7")).toBeUndefined();
  });
});

describe("mentionFieldsMapped (K-059)", () => {
  it("recognizes an index with keyword fields for mentions", async () => {
    const client = clientWith(
      propertiesOf({ mention_usernames: { type: "keyword" }, mention_ids: { type: "keyword" } }),
    );
    expect(await mentionFieldsMapped(client, "rcsearch-messages-v8")).toBe(true);
  });

  it("rejects an index in which the fields were created dynamically as text", async () => {
    // Dynamically, a string becomes `text` with `.keyword`; a `terms` query on
    // `mention_usernames` would then only match by accident (capitalization,
    // word splitting). The indexer must call for a rebuild.
    const client = clientWith(
      propertiesOf({
        mention_usernames: { type: "text", fields: { keyword: { type: "keyword" } } },
        mention_ids: { type: "text", fields: { keyword: { type: "keyword" } } },
      }),
    );
    expect(await mentionFieldsMapped(client, "rcsearch-messages-v7")).toBe(false);
  });

  it("checks both fields, not just the first", async () => {
    // Without this case the `false` claim above would also hold if the check
    // for `mention_ids` did not work at all.
    const client = clientWith(
      propertiesOf({ mention_usernames: { type: "keyword" }, mention_ids: { type: "text" } }),
    );
    expect(await mentionFieldsMapped(client, "rcsearch-messages-v7")).toBe(false);
  });

  it("reports 'unknown' instead of 'rebuild needed' on a read error", async () => {
    const client = {
      indices: {
        getMapping: async () => {
          throw new Error("node gone");
        },
      },
    } as unknown as Client;
    expect(await mentionFieldsMapped(client, "rcsearch-messages-v7")).toBeUndefined();
  });
});

describe("codeTokenFieldsMapped (K-071)", () => {
  const full = {
    code_tokens: { type: "text", analyzer: "code_token" },
    file_code_tokens: { type: "text", analyzer: "code_token" },
    file_type: { type: "keyword" },
  };

  it("recognizes an index with all three fields", async () => {
    const client = clientWith(propertiesOf(full));
    expect(await codeTokenFieldsMapped(client, "rcsearch-messages-v9")).toBe(true);
  });

  it("rejects an index in which one field was created with the standard analyzer", async () => {
    // Created dynamically, `<?php` falls apart into `php` there again, and the
    // search would find thousands of messages instead of the 21 — the indexer
    // must call for a rebuild.
    const client = clientWith(propertiesOf({ ...full, code_tokens: { type: "text" } }));
    expect(await codeTokenFieldsMapped(client, "rcsearch-messages-v8")).toBe(false);
  });

  it("rejects an index without the file field even if the message part is fine", async () => {
    // Both fields ride on the same reindexing; half a state would be an index
    // in which an attached PHP file stays unfindable.
    const client = clientWith(propertiesOf({ code_tokens: full.code_tokens, file_type: full.file_type }));
    expect(await codeTokenFieldsMapped(client, "rcsearch-messages-v8")).toBe(false);
  });

  it("checks every index behind the alias, not just the first", async () => {
    // An alias over old and new index: if the old one comes first in the
    // reply, the check would otherwise report "all there" even though part of
    // the corpus does not carry the fields.
    const client = clientWith({
      "rcsearch-messages-v7": { mappings: { properties: { code_tokens: { type: "text" } } } },
      "rcsearch-messages-v8": { mappings: { properties: full } },
    });
    expect(await codeTokenFieldsMapped(client, "rcsearch-messages-v7,rcsearch-messages-v8")).toBe(false);
  });

  it("reports 'unknown' on a read error", async () => {
    const client = {
      indices: {
        getMapping: async () => {
          throw new Error("node gone");
        },
      },
    } as unknown as Client;
    expect(await codeTokenFieldsMapped(client, "rcsearch-messages-v8")).toBeUndefined();
  });
});

describe("fileIdFieldMapped (K-090)", () => {
  it("recognizes file_id as keyword", async () => {
    const client = clientWith(propertiesOf({ file_id: { type: "keyword" } }));
    expect(await fileIdFieldMapped(client, "rcsearch-messages-v9")).toBe(true);
  });

  it("rejects an index without the field", async () => {
    // An old index gets file_id dynamically as `text` with `.keyword` on the
    // first write. The preview would run on that too (it reads `_source`); the
    // reindex is needed anyway so that the corpus carries one shape. The indexer
    // must call for it, as with the fields from K-047/K-059/K-071.
    expect(await fileIdFieldMapped(clientWith(propertiesOf({ file_type: { type: "keyword" } })), "rcsearch-messages-v9")).toBe(
      false,
    );
  });

  it("rejects a dynamically created field without keyword", async () => {
    const client = clientWith(propertiesOf({ file_id: { type: "text", fields: { keyword: { type: "keyword" } } } }));
    expect(await fileIdFieldMapped(client, "rcsearch-messages-v9")).toBe(false);
  });

  it("checks every index behind the alias, not just the first", async () => {
    const client = clientWith({
      "rcsearch-messages-v8": { mappings: { properties: {} } },
      "rcsearch-messages-v9": { mappings: { properties: { file_id: { type: "keyword" } } } },
    });
    expect(await fileIdFieldMapped(client, "rcsearch-messages-v8,rcsearch-messages-v9")).toBe(false);
  });

  it("reports 'unknown' on a read error", async () => {
    const client = {
      indices: {
        getMapping: async () => {
          throw new Error("node gone");
        },
      },
    } as unknown as Client;
    expect(await fileIdFieldMapped(client, "rcsearch-messages-v9")).toBeUndefined();
  });
});
