"""PLR6301: a method that never uses self."""


class Basket:
    def total(self, prices):
        return sum(prices)
