
def count(i,n):
    if i>n:
        return 
    else:
        print (i)
        count(i+1,n)
        

count(1,5)