// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Alias management. Search never addresses an index directly, but
 * `rcsearch-messages`; only that allows a rebuild to be switched over without
 * interruption.
 *
 * `swapAlias` sends detach and assign in ONE request. Two requests in a row
 * leave a window in which the alias points at nothing and every search answers
 * with 404.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { indexExists } from "./mapping.ts";

export const DEFAULT_ALIAS = "rcsearch-messages";

/**
 * Indices that serve the alias. A missing alias is empty; every other error is
 * thrown, so that a caller does not misread it as "nobody holds the alias" and
 * then deletes the wrong index.
 */
export async function aliasHolders(client: OpenSearchClient, alias: string = DEFAULT_ALIAS): Promise<string[]> {
  try {
    const response = await client.indices.getAlias({ name: alias });
    return Object.keys(response.body as Record<string, unknown>);
  } catch (error) {
    const status = (error as { meta?: { statusCode?: number } }).meta?.statusCode;
    if (status === 404) return [];
    throw error;
  }
}

/**
 * Repoints the alias to `newIndex` and detaches all other indices in the same
 * request. The previous index stays in place — cleanup happens only once the
 * new state has been checked.
 */
export async function swapAlias(
  client: OpenSearchClient,
  alias: string,
  newIndex: string,
): Promise<void> {
  if (!(await indexExists(client, newIndex))) {
    throw new Error(`Alias ${alias} cannot point at ${newIndex}: the index does not exist.`);
  }
  const previous = (await aliasHolders(client, alias)).filter((held) => held !== newIndex);
  await client.indices.updateAliases({
    body: {
      actions: [
        ...previous.map((held) => ({ remove: { index: held, alias } })),
        { add: { index: newIndex, alias } },
      ],
    },
  });
}
