// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Code strings such as `<?php` or `</script>` (K-071).
 *
 * The analyzer of the message (`de`) splits at punctuation: `<?php` becomes
 * `php`, `</script>` becomes `script`. In the collection `<?php` stands in 21
 * messages, `php` in 4,666 — the strings cannot be told apart by the word
 * search, and a hit on `<?php` is therefore unusable.
 *
 * Hence a separate field with an analyzer that splits only at whitespace. The
 * analyzer alone does not suffice, though: `</script>` stands in the text almost
 * always behind a `>`, `"` or `(`, and a pure whitespace tokenizer, measured
 * against the collection, found it in only 184 of 380 messages. The word list is
 * therefore built here, with two rules measured against the collection (379 of
 * 380, `<?php` 21 of 21):
 *
 * 1. Before every `<` a new word begins — a tag or a PHP opener almost always
 *    starts something new in code (`origin"></script>` → `</script>`).
 * 2. A word with code characters additionally gets a form without edge
 *    punctuation (`</script>)` → `</script>`, `` `<?php` `` → `<?php`).
 *
 * Limit, which also stands in the help: the string counts when it stands at one
 * of these edges. If it stands in the middle of a longer word
 * (`<script></script>-tags`), it stays a part of it and is not found.
 */

/** Characters that make a word a code string. */
const CODE_CHAR = /[<>?\/{}\[\]=;()|&$`]/;

/**
 * Edge punctuation that does not belong to the string. `<`, `>`, `?` and `/` are
 * deliberately absent: they sit inside `<?php` and `</script>` themselves.
 */
const EDGE_PUNCTUATION = /^[.,;:!?"'`()[\]\\]+|[.,;:!?"'`()[\]\\]+$/g;

/** Does the text contain one of the characters after which a separate field pays off? */
export function hasCodeChars(text: string): boolean {
  return CODE_CHAR.test(text);
}

/**
 * Words of a text that go into the index as code strings; empty when the text
 * contains none of the characters.
 *
 * The order stays that of the text, repetitions remain: the analyzer there
 * splits again at exactly these whitespaces, and a phrase search
 * (`"error <?php"`) checks neighbourhood — if a doubled word dropped out, two
 * words would stand next to each other that do not stand next to each other in
 * the text, and the phrase would hit wrongly or not at all.
 */
export function codeTokensOf(text: string): string[] {
  if (!hasCodeChars(text)) return [];
  const tokens: string[] = [];
  const add = (token: string): void => {
    if (token.length > 0) tokens.push(token);
  };
  for (const chunk of text.split(/\s+/)) {
    for (const token of chunk.split(/(?=<)/)) {
      if (token.length === 0) continue;
      add(token);
      if (!hasCodeChars(token)) continue;
      const trimmed = token.replace(EDGE_PUNCTUATION, "");
      if (trimmed.length > 0 && trimmed !== token && hasCodeChars(trimmed)) add(trimmed);
    }
  }
  return tokens;
}

/**
 * Punctuation that may stand at the end without a word becoming a code string:
 * `why?` and `price,` are text.
 *
 * Deliberately narrow — `(` and `)` are absent because they occur in code
 * (`alert(1)`) and the card lists them as characters of the string.
 */
const TRAILING_SENTENCE = /[?!,;:.]+$/;

/**
 * The search word as a code string (K-071): lowercased and without the asterisk,
 * which means nothing here; `undefined` when it is none.
 *
 * A `term` is not analyzed — hence the spelling has to be lowercase already
 * here, otherwise `<?PHP` would find nothing. An appended punctuation mark does
 * not make a word a string: the decision is taken only without that character.
 * An asterisk at the end is no word beginning with strings, otherwise `<?php*`
 * would again hit everything with "php".
 */
export function codeWordValue(word: string): string | undefined {
  const bare = word.endsWith("*") ? word.slice(0, -1) : word;
  const value = bare.replace(TRAILING_SENTENCE, "");
  if (value.length === 0 || !hasCodeChars(value)) return undefined;
  return value.toLowerCase();
}
