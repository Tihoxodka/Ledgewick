"""What is a rule of a language and not a text or a list of words: numbers aloud, dates, names in cases, private data.

`companion/languages/<id>` has the functions of default.py under the same names. What a language does not have is done the
default way, which is simple but true. Only `private_in` has no default: without a filter of its own, tested on real phrases,
a language keeps the search off.
"""

import importlib
import importlib.util
from types import SimpleNamespace

from . import default


def rules_of(id: str) -> SimpleNamespace:
    found = vars(default).copy()
    if importlib.util.find_spec(f"{__name__}.{id}"):
        found |= vars(importlib.import_module(f"{__name__}.{id}"))
    return SimpleNamespace(**{name: rule for name, rule in found.items() if not name.startswith("_")})
