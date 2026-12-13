import logging

logger = logging.getLogger(__name__)


def report(total):
    logger.info("total: %s", total)
    return total
