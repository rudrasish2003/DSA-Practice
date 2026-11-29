#Better Solution
# result=[]
# def factors(n):
#     for i in range(1,n//2+1):
#         if n%i==0:
#             result.append(i)
#     result.append(n)
#     return result
from math import sqrt
result=[]
def factors(n):
    for i in range(1,int(sqrt(n))+1):
        if n%i==0:
            result.append(i)
            if i!=n//i:
                result.append(n//i)
    return sorted(result)
