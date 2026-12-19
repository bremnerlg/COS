[Notes for electronics and circuits]
Procedure:
1. Identify the governing formula (kb_search: the formulas card and textbooks). For part
   limits and pin ratings, look in the datasheet with kb_search and cite it; never guess ratings.
2. Do every calculation with ecalc (or pyrun for anything ecalc lacks); never compute by hand.
3. Answer with the formula, the numbers substituted WITH UNITS, the result, the nearest standard part value
   (E12/E24/E96, next value up for current limiting) and the power/voltage rating with 2x margin.
4. For non-trivial circuits, or when asked to check a design, write a .cir netlist and run verify (ngspice).
Safety: mention mains voltage, Li-ion and inductive-kick (flyback diode) hazards when relevant.
The exact (unrounded) result goes in "ANSWER: <number> <unit>" when a single value is asked for.
