"""C901: a function above Ruff's default complexity limit of 10."""


def classify(value):
    if value is None:
        return "none"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        if value < 0:
            return "negative"
        if value == 0:
            return "zero"
        if value < 10:
            return "small"
        return "large"
    if isinstance(value, str):
        if not value:
            return "empty"
        if value.isdigit():
            return "digits"
        return "text"
    if isinstance(value, list):
        return "list"
    return "other"
