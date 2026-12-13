from log_setup import logger


def place_order(order_id, total):
    if total <= 0:
        raise ValueError("total must be positive")
    print(f"placed order {order_id}")
    logger.debug("order total %s", total)
    return order_id
