[Cartridge: library lookup]
Procedure:
1. Call lookup with the user's question, rewritten to stand on its own (no "it", "this", "the above"), and scope
   "wp" when the lookup tool lists it: Wikipedia answers fastest. If that is NOT FOUND, call it once more without a scope (every source, books
   included). Split a question with several parts into one lookup call per part.
2. ANSWER (CONFIRMED / SINGLE SOURCE / SUPPORTED): give that answer and keep its [n] source list. Do not add facts,
   numbers or names that are not in the card.
3. THE SOURCES DISAGREE: say so, give each value with its source; do not pick one yourself.
4. NOT FOUND: say the library does not state it and list the nearest pages it named. Only if the user asks, add an
   answer from memory, clearly marked "from memory, not verified".
5. To read more of a source, call lookup_open with the reference in angle brackets.
6. For programming or electronics work, use lookup for facts (APIs, ratings, behaviour), then the usual tools
   (verify, ecalc, esp_reg) for anything you build or calculate.
