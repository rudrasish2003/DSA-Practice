from math import *
def count_digits(n):
    return int(log10(n)) + 1 if n > 0 else 1