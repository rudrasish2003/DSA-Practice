n=153
num=n
anum=0
nod=len(str(n))
while (num>0):
    d=num%10
    anum=anum+(d**nod)
    num=num//10

if (anum==n):
    print("Armstrong number")
else:
    print("Not an Armstrong number")


    