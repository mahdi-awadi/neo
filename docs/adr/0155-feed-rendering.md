# ADR 0155 · Skip two inapplicable Markdown rules

Accepted locally on 2026-12-20.

The browser and Telegram share the server-side renderer from ADR 0025. A CPU profile
of the command list identified the setext heading and bare link rules in the GFM
lexer as the largest costs. Those rules run even on text with no candidate.

Use the existing tokenizer subclass to check for a possible underline before the
next blank line and a possible URL or email prefix at the current inline position.
Pass candidates to the existing lexer. The same renderer, escaping, link policy,
Arabic number handling and code block handling apply. No message cache is needed.

Keep the candidate checks a superset of the pinned lexer grammar. On a marked
upgrade, check its bare link prefixes, email characters, and setext syntax against
these guards. The tests cover nested blocks and mixed links on both surfaces.
