"""
The start of the lab's final test (docs/holdout-fase1.md). From that moment until the outcome of the test is on record,
nothing in this folder brings in prices: README.md, "The final test's prices". Standard library only.
"""
import time

# T: Friday 15 January 2027 17:00 New York (22:00 UTC), in seconds; the same moment as LAB_CUTOFF_T in src/core/labCutoff.ts.
CUTOFF_T = 1800050400


def prices_closed():
    return time.time() >= CUTOFF_T
