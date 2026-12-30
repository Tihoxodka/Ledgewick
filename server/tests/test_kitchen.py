"""Cooking together: real recipes only, one step at a time, timers, and what may be remembered."""

import asyncio
from contextlib import contextmanager
import json
from types import SimpleNamespace
from unittest.mock import patch

from companion import ask_claude, kitchen, language, recipes
from companion.chat_history_manager import open_db
from companion.recipes import Recipe

from .test_companion import her
from .test_english import english
from .test_news import model

WISH = {"cook": True, "dish": "", "have": ["курица", "рис"], "avoid": ["грибы", "шампиньоны"]}
PLOV = Recipe(
    "Плов с курицей", "https://www.plov.example/1", ["Куриное филе 600 г", "Рис 2 ст. л.", "Соль"],
    ["Нарежьте курицу.", "Обжарьте 5–7 минут, добавьте рис и тушите 1 час 20 минут.", "Подавайте."], "4", 100,
)
SOUP = Recipe("Суп с грибами", "https://soup.example/2", ["Курица 1 шт", "Шампиньоны 200 г"], ["Сварите."])
RICE = Recipe("Рис по-домашнему", "https://rice.example/3", ["Рис 1 стакан", "Вода 2 стакана"], ["Промойте рис.", "Варите 20 минут."])


@contextmanager
def at_home(*answers, pages=(), id="kitchen", **status):
    """A talk in the kitchen. Yields say(phrase), search(text) and what the app got"""
    kitchen.clear()
    sent = []
    context = SimpleNamespace(
        teacher=None, unrestricted=False, claude="on", claude_provider="claude", client_uid="u", character=her(id),
        mac_tools_status={"timers": True, **status}, last_search_answered_at=0.0,
    )

    async def send(raw):
        sent.append(json.loads(raw))

    async def read_all(_):
        return [*pages]

    def say(phrase):
        reply = asyncio.run(kitchen.answered(context, phrase, send, None))
        if not reply:
            kitchen.pass_by()
        return reply and reply.text.removeprefix("[neutral] ")

    def search(text="https://a.example/1", error=""):
        return asyncio.run(kitchen.found(context, sent[-1]["id"], text, error)).text.removeprefix("[neutral] ")

    with model(*(answers or [{"cook": False}])) as asked, patch.object(recipes, "read_all", read_all):
        try:
            yield SimpleNamespace(say=say, search=search, sent=sent, context=context, asked=asked)
        finally:
            kitchen.clear()


def test_a_recipe_from_the_question_to_the_last_step():
    with at_home(WISH, pages=[SOUP, RICE, PLOV]) as k:
        assert k.say("Что приготовить из курицы и риса? Я не ем грибы") == language.note("kitchen.searching")
        ask = k.sent[-1]
        assert ask["type"] == "claude-ask" and ask["about"] == "recipe" and "курица, рис" in ask["question"] and "Анна" not in ask["question"]
        offer = k.search()
        assert "Первый: Плов с курицей, с сайта plov.example, 1 час 40 минут." in offer and "Второй: Рис" in offer
        assert "Суп" not in offer and "грибы" in offer and ask["id"] not in ask_claude.pending
        begun = k.say("Давай первый")
        assert "порций 4" in begun and "600 граммов" in begun and "2 столовые ложки" in begun and "Нарежьте" not in begun
        assert k.say("А соль какую брать?") is None and "Плов" in kitchen.note_about()
        assert kitchen.asks_of_it("Чем заменить рис?") and not kitchen.asks_of_it("Кто сейчас президент Франции?")
        assert k.say("Дальше.") == "Шаг 1. Нарежьте курицу."
        assert k.say("Готово, дальше").endswith("Поставить таймер, 5 минут?")
        assert "5 минут" in k.say("Да") and k.sent[-1] == {"type": "timer", "id": k.sent[-1]["id"], "seconds": 300, "step": 2}
        rang = kitchen.rang({"id": k.sent[-1]["id"], "seconds": 300, "step": 2}).text
        assert "Время вышло" in rang and "1 час 20 минут?" in rang
        assert k.say("нет") == language.note("kitchen.say-next")
        assert k.say("повтори, пожалуйста").startswith("Шаг 2.") and k.say("назад").startswith("Шаг 1.")
        k.say("дальше")
        assert k.say("дальше") == "Последний шаг. Подавайте."
        assert language.note("kitchen.did-you-like") in k.say("всё, готово")


def test_only_the_dish_and_the_food_leave_the_house():
    with at_home(WISH | {"dish": "плов"}) as k:
        k.say("Меня зовут Анна, найди рецепт плова")
        assert set(k.sent[-1]) == {"type", "id", "question", "about"} and "Анна" not in k.sent[-1]["question"]


def test_nothing_is_made_up_when_no_page_was_read():
    with at_home(WISH) as k:
        k.say("что приготовить из курицы")
        assert k.search() == language.note("kitchen.not-found") and not kitchen.table.stage
        k.say("что приготовить из курицы")
        assert k.search("", "limit") == ask_claude.failure("limit", "claude")
    with at_home(WISH, pages=[SOUP]) as k:
        k.say("что приготовить из курицы")
        assert k.search() == language.note("kitchen.only-forbidden")


def test_she_asks_what_is_at_home_first():
    nothing = {"cook": True, "dish": "", "have": [], "avoid": ["лук"]}
    with at_home(nothing, WISH) as k:
        assert k.say("Давай что-нибудь приготовим") == language.note("kitchen.what-is-there") and not k.sent
        k.say("Курица и рис")
        assert "лук" in k.sent[-1]["question"] and "курица" in k.sent[-1]["question"]


def test_what_was_liked_is_remembered_once_and_never_from_incognito():
    def facts():
        with open_db("tastes") as db:
            return [row["text"] for row in db.execute("SELECT text FROM facts WHERE forgotten IS NULL")]

    def cooked(k, unrestricted=False):
        k.context.unrestricted = unrestricted
        kitchen._begin(RICE)
        kitchen.table.step = 2
        return k.say("дальше")

    with at_home(id="tastes") as k:
        cooked(k)
        assert "не предлагаю" in k.say("Нет, не очень") and facts() == ["Не понравилось блюдо «Рис по-домашнему», рецепт с сайта rice.example"]
        cooked(k)
        assert "по вкусу" in k.say("Очень вкусно!") and facts() == ["Понравилось блюдо «Рис по-домашнему», рецепт с сайта rice.example"]
        assert kitchen._tastes("tastes") == facts()
        assert "запомню" not in cooked(k, unrestricted=True) and not k.say("Очень вкусно!") and len(facts()) == 1


def test_incognito_searches_only_when_told_to_and_leaves_nothing():
    with at_home(WISH) as k:
        k.context.unrestricted = True
        assert k.say("что приготовить из курицы и риса") is None and not k.asked
        with patch.object(ask_claude, "open_db", side_effect=AssertionError("written down")):
            assert k.say("найди в интернете рецепт из курицы и риса")
        id = k.sent[-1]["id"]
        kitchen.clear()
        assert id not in ask_claude.pending and kitchen.table == kitchen.Table()


def test_timers_without_a_recipe():
    with at_home() as k:
        assert k.say("Поставь таймер на двадцать пять минут.") == "Таймер поставлен: 25 минут."
        assert k.say("поставь таймер на полчаса") and k.sent[-1]["seconds"] == 1800
        assert k.say("Поставь таймер") == language.note("kitchen.timer.how-long") and k.say("Полтора часа") == "Таймер поставлен: 1 час 30 минут."
        left = k.say("Сколько осталось на таймере?")
        assert left.count("Осталось") == 3
        assert k.say("Отмени таймер на полчаса") == language.note("kitchen.timer.off") and len(k.sent[-1]["ids"]) == 1 and len(kitchen.table.timers) == 2
        assert k.say("Убери все таймеры") and not kitchen.table.timers and k.say("отмени таймер") == language.note("kitchen.timer.none")
        assert k.say("Расскажи, кто придумал таймер") is None
        assert "Прошло" not in kitchen.rang({"id": 5, "seconds": "x"}).text


def test_an_older_app_and_a_lesson_know_nothing_of_the_kitchen():
    with at_home(WISH, timers=False) as k:
        assert k.say("поставь таймер на 5 минут") is None and k.say("что приготовить из курицы") is None and not k.asked


def test_usual_talk_is_left_alone():
    with at_home() as k:
        for phrase in ("Я вчера приготовил борщ", "Как дела?", "Дальше", "Да", "Поставь музыку", "Сколько времени?", "Что ты сегодня делала?"):
            assert k.say(phrase) is None, phrase
        assert not k.asked and not k.sent
        kitchen._begin(PLOV)
        for phrase in ("А что дальше будет в сериале?", "Готов поспорить, ты не знаешь", "Давай поговорим о кино", "Мне сказали повторить анализы"):
            assert k.say(phrase) is None, phrase


def test_lengths_of_time():
    for text, seconds in {
        "Варите 20 минут": [1200], "20–25 минут": [1200], "от 5 до 7 минут": [300], "10мин": [600], "1 час 20 минут": [4800], "1 ч. 30 мин.": [5400],
        "полчаса": [1800], "полтора часа": [5400], "два часа с половиной": [9000], "час двадцать.": [4800], "через час": [3600], "на минуту": [60],
        "Жарьте 3 минуты, затем тушите 40 минут": [180, 2400], "2 ч. л. соли": [], "сейчас": [], "несколько часов": [], "при 180 градусах": [],
        "сто двадцать секунд": [120], "1 час при 180 градусах": [3600],
    }.items():
        assert kitchen.durations(text) == seconds, text
    with english():
        for text, seconds in {
            "for twenty five minutes": [1500], "half an hour": [1800], "an hour and a half": [5400], "1 hour 20 minutes": [4800], "20 to 25 minutes": [1200],
            "1 hour and 5 minutes": [3900], "a minute": [60], "many hours": [], "30 secs": [30], "2 minced onions": [],
        }.items():
            assert kitchen.durations(text) == seconds, text
        assert kitchen.said_time(4801) == "1 hour 20 minutes 1 second"


def test_measures_in_full():
    from companion.languages import en, ru

    for short, full in {
        "Мука 600 г": "Мука 600 граммов", "Масло 2 ст. л.": "Масло 2 столовые ложки", "Соль 0,5 ч.л.": "Соль 0,5 чайной ложки", "Яйцо 3 шт.": "Яйцо 3 штуки",
        "Молоко 1 л": "Молоко 1 литр", "Курица 1 кг": "Курица 1 килограмм", "Рис 21 г": "Рис 21 грамм", "5 ст.л. муки": "5 столовых ложек муки", "2 груши": "2 груши", "1 лук": "1 лук", "Сахар 1 ст. л.": "Сахар 1 столовая ложка",
    }.items():
        assert ru.measures(short) == full
    assert en.measures("2 tbsp oil, 1 tsp salt") == "2 tablespoons oil, 1 teaspoon salt"


def test_pages():
    data = {"@graph": [{"@type": "WebPage"}, {
        "@type": ["Recipe"], "name": "Каша &amp; ягоды", "recipeIngredient": ["Крупа 1 стакан", "Вода"], "totalTime": "PT1H5M", "recipeYield": ["2 порции"],
        "recipeInstructions": [{"@type": "HowToSection", "itemListElement": [{"@type": "HowToStep", "text": "Шаг 1. Залейте крупу. [joy] https://x.example"}]}, "Варите."],
    }]}
    page = f'<h1>x</h1><script type="application/ld+json">{json.dumps(data)}</script>'
    r = recipes.read_page(page, "https://www.kasha.example/1")
    assert (r.title, r.site, r.servings, r.minutes, r.steps) == ("Каша & ягоды", "kasha.example", "2", 65, ["Залейте крупу.", "Варите."])
    marked = """<h1>Чай</h1><ul><li itemprop="recipeIngredient">Чай</li><li itemprop="recipeIngredient">Вода</li></ul>
        <div itemprop="recipeInstructions"><p>Вскипятите воду.</p><p>Заварите чай.</p></div>"""
    assert recipes.read_page(marked, "https://tea.example").steps == ["Вскипятите воду.", "Заварите чай."]
    assert recipes.read_page("<h1>Новости</h1><p>Рецептов нет</p>", "https://a.example") is None
    long = recipes._steps(["Режьте лук. " * 60 + "Добавьте 2 ст. л. масла."])
    assert all(len(step) <= recipes.STEP_CHARS for step in long) and len(long) == 1 + len(" ".join(long)) // recipes.STEP_CHARS


def test_only_pages_of_the_internet_are_read():
    assert recipes.addresses("1. https://a.example/x, 2. (https://b.example/y) http://c.example https://a.example/x") == ["https://a.example/x", "https://b.example/y"]
    for url in ("http://example.com", "https://127.0.0.1/", "https://10.0.0.1/", "https://[::1]/", "https://localhost/", "https://192.168.1.1/x", "https://example.com:8443/"):
        assert not asyncio.run(recipes._is_public(url)), url


def test_an_interrupted_step_does_not_go_into_the_talk():
    kitchen.clear()
    kitchen.table.saying = "[step]"
    assert kitchen.interrupted("Нарежьте") == "[step]" and kitchen.interrupted("") == ""
    kitchen.clear()
    assert kitchen.interrupted("Нарежьте") == "Нарежьте"


def test_the_same_in_english():
    pie = Recipe("Apple Pie", "https://pie.example/1", ["6 apples", "2 tbsp butter"], ["Peel the apples.", "Bake for 45 to 50 minutes."], "8", 70)
    with english(), at_home({"cook": True, "dish": "apple pie", "have": [], "avoid": ["nut"]}, pages=[pie], id="kitchen-en") as k:
        assert k.say("Find me a recipe for apple pie") == language.note("kitchen.searching") and k.sent[-1]["question"] == "A recipe: apple pie. Without: nut."
        assert "Apple Pie, from pie.example, 1 hour 10 minutes." in k.search()
        assert "2 tablespoons butter" in k.say("Yes, let's take it") and k.say("Okay, next") == "Step 1. Peel the apples."
        assert k.say("What can I use instead of butter?") is None and kitchen.asks_of_it("What can I use instead of butter?")
        assert k.say("I'm done, next step please").endswith("Shall I set a timer, 45 minutes?")
        assert k.say("Yes please").startswith("The timer is set: 45 minutes.") and "Left: 4" in k.say("How long is left on the timer?")
        assert k.say("What did you say?").startswith("The last step.") and "enjoy your meal" in k.say("next")
        assert "you like Apple Pie" in k.say("It was delicious") and kitchen._tastes("kitchen-en")
