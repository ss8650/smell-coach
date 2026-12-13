import logging

logger = logging.getLogger(__name__)


class Report:
    def render(self, rows):
        print("rendering", len(rows))
        return "\n".join(rows)
