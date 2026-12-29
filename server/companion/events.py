"""What happens besides words: a tease, a lesson, the first start. The app names the event, the pack tells it to the character."""

from . import language
from .language import fill


def told(event: str, **about) -> str:
    """The text of the event for the character. A KeyError or a TypeError: there is no such event."""
    text = language.current().events[event]
    match event:
        case "tease":
            programs = ", ".join(fill(text["program"], name=name) for name in about["apps"])
            manner = text["manners"][about["turn"] % len(text["manners"])]
            return fill(text["text"], what=fill(text["kinds"][about["kind"]], programs=programs), manner=manner)
        case "first-start":
            return text["little-known" if about["facts"] else "nothing-known"]
    return text
