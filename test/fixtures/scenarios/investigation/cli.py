import sys

from orders import place_order


def main(argv):
    order_id = place_order(argv[1], float(argv[2]))
    print(order_id)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
