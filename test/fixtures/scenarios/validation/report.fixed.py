import logging

logger = logging.getLogger(__name__)


class Report:
    def render(self, rows):
        logger.info("rendering %d", len(rows))
        return "\n".join(rows)
