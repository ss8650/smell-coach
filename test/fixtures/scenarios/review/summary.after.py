from report import report


def summarise(values):
    """Log and return the total of values."""
    return report(sum(values))
