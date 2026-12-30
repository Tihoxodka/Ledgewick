"""The rules for a language that has none of its own."""

from datetime import date, datetime
import re
import unicodedata

# Whether the Swedish lesson works for those who speak this language. It listens for words of the native language among the
# Swedish ones, so it needs a recognizer that writes them in its own way and is_word that knows them
LESSON = False

# --- Words ---


def plain(word: str) -> str:
    """The word to compare with others."""
    return word.casefold()


def sound(word: str) -> str:
    """Rough Latin spelling, to know a name written in another alphabet."""
    letters = unicodedata.normalize("NFKD", word.casefold())
    return "".join(c for c in letters if not unicodedata.combining(c))


def any_case(name: str) -> str:
    """A pattern of a name in any case."""
    return re.escape(name.casefold())


def name_cases(name: str) -> dict[str, str]:
    """The name in every case the packs need: to (write to ...), with (a talk with ...). Without cases it is the same."""
    return {}


def in_latin(name: str) -> str:
    """A name in the Latin alphabet, for a talk in another language."""
    return name


def in_country(name: str) -> str:
    """Where somebody lives, for a question to the search. Without cases the name of the country is enough."""
    return name


def is_word(word: str) -> bool:
    """Whether it is a word of the language. Without a dictionary nothing is known."""
    return False


# --- Numbers ---


def say_numbers(text: str) -> str:
    """The same sentence as people say it aloud. Here the voice reads digits by itself."""
    return text


def numbers_in(text: str) -> set[str]:
    """To compare two texts: whether one has a number the other has not."""
    return set(re.findall(r"\d+", text))


def in_digits(text: str) -> str:
    """Numbers said in words, in digits, and half an hour in minutes: "twenty five minutes" is "25 minutes"."""
    return text


def counted(n: int, forms: list[str]) -> str:
    """The number with its word in the right form: "1 minute", "5 minutes"."""
    return f"{n} {forms[0] if n == 1 else forms[-1]}"


def measures(text: str) -> str:
    """The short names of measures in a recipe in full: "2 tbsp" is "2 tablespoons"."""
    return text


# --- Dates ---


def weekday(day: date) -> str:
    return f"{day:%A}"


def named(day: date) -> str:
    """With the day of the week"""
    return f"{day:%A}, {day}"


def in_full(day: date) -> str:
    return day.isoformat()


def near(day: date, now: datetime) -> str:
    """For a list of events: today, tomorrow, the day of the week"""
    return named(day)


def clock(now: datetime) -> str:
    return f"{now:%H:%M}"


def distance(day: date, today: date) -> str:
    """In 3 days, 5 days ago"""
    return f"{(day - today).days:+d} d"


def period(text: str, today: date) -> tuple[date, date] | None:
    """The past days named in the text, first and last"""


def asked_period(text: str, today: date) -> tuple[date, date] | None:
    """The past days he asks about, or None if the phrase is not such a question"""


def spoken_times(text: str) -> list[tuple[str, str]]:
    """Times said in words that a model counts wrongly, with what they mean: ("a quarter past eight", "8:15")."""
    return []


# --- Letters and pages ---


def language_of(text: str) -> str:
    """A code like "en", or nothing if it cannot be told. The answer to a letter is written in its language."""
    return ""


def is_garbled(heard: str) -> bool:
    """Whether the usual recognizer wrote this down from a speech in another language."""
    return False


def is_own_text(text: str) -> bool:
    """Whether it can be read aloud as it is. If not, the model translates it."""
    return False


# --- Questions to the search ---

private_in = None


def is_underspecified(question: str) -> bool:
    """Whether the question points at something the search cannot see: "these people", "from the last post"."""
    return False


def warn_without_names() -> bool:
    """Whether the filter does not know the surname."""
    return False
