n=[1,2,3,4,5,6,7,8,9,10,1,2,3,4,5]
m=[10,222,1,3,-1]
hashlist=11*[0]
for num in n:
    hashlist[num]+=1
for num in m:
    if num<0 or num>10:
        print(0)
    else:
        print(hashlist[num])
        