class Refusal(Exception):
    """An answer "no" with a code. Its words are in the app: "error.<code>" in packs/languages/<id>/app.json."""

    def __init__(self, code, permission=None, **values):
        self.code, self.permission, self.values = code, permission, values
