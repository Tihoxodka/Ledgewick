"""Days in the user's words: which past days they ask about, how far a deadline is."""

import re
from datetime import date, datetime, timedelta

from .words import MONTHS, WEEKDAYS

_MONTH = "|".join(MONTHS).lower()
_DAY = r"(\d{1,2})(?:st|nd|rd|th)?"
_DATES = (  # the day, the month and the year, by the names of the groups
    re.compile(rf"\b(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?(?P<month>{_MONTH})\b(?:,?\s+(?P<year>\d{{4}}))?"),
    re.compile(rf"\b(?P<month>{_MONTH})\s+(?:the\s+)?(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\b(?:,?\s+(?P<year>\d{{4}}))?"),
)
_WEEKDAY = re.compile(rf"\b(?:on|since|last|this|past)\s+(?:last\s+|this\s+)?({'|'.join(WEEKDAYS).lower()})\b")
_DAY_OF_MONTH = re.compile(rf"\bon\s+the\s+{_DAY}\b")
_IN_MONTH = re.compile(rf"\b(?:in|last|back in|during)\s+({_MONTH})\b")
_NUMBERS = {
    "a": 1, "an": 1, "one": 1, "two": 2, "couple": 2, "three": 3, "four": 4, "five": 5,
    "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
}  # fmt: skip
_AGO = re.compile(rf"\b(?:(\d{{1,3}}|{'|'.join(_NUMBERS)})\s+)(?:of\s+)?(day|week|month)s?\s+ago\b")
# A question about what was, not "yesterday I went to the cinema" and not "what do I have tomorrow"
_ASKS = re.compile(r"\?|\b(what|which|who|whom|where|when|how|did|do you (?:remember|recall)|remind|recall|tell me|sum up|summari[sz]e)\b")
_PAST = re.compile(
    r"\b(said|say|told|tell me about|talked|talk about|discuss(?:ed)?|spoke|speak about|chatted|chat about|mentioned|mention|remember"
    r"|recall|asked|ask you|did|done|decided|decide|agreed|agree on|planned|plan(?:ning)? to|was|were|been|happened|happen|stopped|left off|had)\b"
)


def weekday(day: date) -> str:
    return WEEKDAYS[day.weekday()]


def named(day: date) -> str:
    """Tuesday, 22 December 2026"""
    return f"{WEEKDAYS[day.weekday()]}, {day.day} {MONTHS[day.month - 1]} {day.year}"


def in_full(day: date) -> str:
    """22 December 2026"""
    return f"{day.day} {MONTHS[day.month - 1]} {day.year}"


def near(day: date, now: datetime) -> str:
    """tomorrow, Wednesday 23 December"""
    word = {-1: "yesterday, ", 0: "today, ", 1: "tomorrow, "}.get((day - now.date()).days, "")
    year = f" {day.year}" if day.year != now.year else ""
    return f"{word}{WEEKDAYS[day.weekday()]} {day.day} {MONTHS[day.month - 1]}{year}"


def clock(now: datetime) -> str:
    """6:25 PM"""
    return f"{now.hour % 12 or 12}:{now:%M} {'AM' if now.hour < 12 else 'PM'}"


def distance(day: date, today: date) -> str:
    """today, tomorrow, in 3 days, yesterday, 5 days ago"""
    n = (day - today).days
    near = {0: "today", 1: "tomorrow", -1: "yesterday"}
    return near.get(n) or (f"in {n} days" if n > 0 else f"{-n} days ago")


def _month(year: int, month: int) -> tuple[date, date]:
    following = date(year + month // 12, month % 12 + 1, 1)
    return date(year, month, 1), following - timedelta(days=1)


def period(text: str, today: date) -> tuple[date, date] | None:
    """The past days named in the text, first and last"""
    text = text.casefold()

    def back(first: int, last: int | None = None) -> tuple[date, date]:
        return today - timedelta(days=first), today - timedelta(days=first if last is None else last)

    if re.search(r"\bday before yesterday\b", text):
        return back(2)
    if re.search(r"\b(yesterday|last night)\b", text):
        return back(1)
    if m := _AGO.search(text):
        n = int(m[1]) if m[1].isdigit() else _NUMBERS[m[1]]
        if m[2] == "day":
            return back(n + 1, max(n - 1, 1)) if m[1] == "couple" else back(n)
        size, around = (7, 1) if m[2] == "week" else (30, 5)  # "a week ago" is seldom exact
        return back(n * size + around, n * size - around)
    if re.search(r"\b(a )?(few|several|some) days ago\b|\bthe other day\b", text):
        return back(7, 2)
    monday = today - timedelta(days=today.weekday())
    if re.search(r"\b(last|previous|past) week\b", text):
        return monday - timedelta(days=7), monday - timedelta(days=1)
    if re.search(r"\bthis week\b", text):
        return monday, today
    if re.search(r"\b(last|this|past|over the|at the|on the) weekend\b", text):
        saturday = today - timedelta(days=(today.weekday() - 5) % 7)
        return saturday, min(saturday + timedelta(days=1), today)
    if m := _WEEKDAY.search(text):
        return back((today.weekday() - [day.lower() for day in WEEKDAYS].index(m[1])) % 7 or 7)
    if re.search(r"\b(last|previous|past) month\b", text):
        return _month(today.year - (today.month == 1), (today.month - 2) % 12 + 1)
    months = [month.lower() for month in MONTHS]
    if m := next(filter(None, (pattern.search(text) for pattern in _DATES)), None):
        month, year = months.index(m["month"]) + 1, int(m["year"] or today.year)
        try:
            day = date(year, month, int(m["day"]))
            if day > today and not m["year"]:
                day = date(year - 1, month, int(m["day"]))
        except ValueError:
            return None
        return (day, day) if day <= today else None
    if m := _DAY_OF_MONTH.search(text):
        first = today.replace(day=1)
        for month in (first, (first - timedelta(days=1)).replace(day=1)):
            try:
                day = month.replace(day=int(m[1]))
            except ValueError:
                continue
            if day <= today:
                return day, day
        return None
    if m := _IN_MONTH.search(text):
        month = months.index(m[1]) + 1
        first, last = _month(today.year - (month > today.month), month)
        return first, min(last, today)
    if re.search(r"\b(today|this morning|earlier today)\b", text):
        return back(0)
    return None


def asked_period(text: str, today: date) -> tuple[date, date] | None:
    """The past days they ask about, or None if the phrase is not such a question"""
    lower = text.casefold()
    if not _ASKS.search(lower) or not _PAST.search(lower):
        return None
    return period(text, today)
