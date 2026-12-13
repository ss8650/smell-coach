class Report:
    def magnitude(self, value):
        return abs(value)
    def scale(self, value):
        return value * 2


def describe(report):
    return report.scale(1)
