from log_setup import logger


def restock(item, quantity):
    print(f"restocking {item}")
    logger.debug("quantity %s", quantity)
    return quantity
