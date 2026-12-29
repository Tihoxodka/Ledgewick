"""Only for pytest. The usual way is: uv run python -m tests.test_companion"""

import pytest


@pytest.fixture(autouse=True)
def temporary_folder(tmp_path, monkeypatch):
    """The tests write private/my_names.txt and a memory of their own.

    In the project folder that would replace the real names, and then the surname
    would no longer be cut out of the questions to the cloud.
    """
    monkeypatch.chdir(tmp_path)
