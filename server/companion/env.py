"""Switches the service sets for this server, see README.md."""

import os
import time


def use_local_time(zone: str) -> None:
    """The clock of a server often shows UTC, and the user lives in another zone. Empty: the clock is right."""
    if not zone:
        return
    os.environ["TZ"] = zone
    if hasattr(time, "tzset"):  # Windows has none, its clock is local anyway
        time.tzset()


def from_env(name: str) -> tuple[str, ...]:
    """A list from the environment: «a, b» -> ("a", "b")."""
    return tuple(x.strip() for x in os.environ.get(name, "").split(",") if x.strip())
