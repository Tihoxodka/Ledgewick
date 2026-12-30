"""The rules of Russian."""

from .dates import asked_period, clock, distance, in_full, named, near, period, spoken_times, weekday
from .letters import is_garbled, is_own_text, language_of
from .morph import any_case, in_country, in_latin, is_word, name_cases, plain, sound
from .numbers import counted, dictated, in_digits, measures, numbers_in, say_numbers
from .privacy import is_underspecified, personal_in, private_in, warn_without_names

LESSON = True
