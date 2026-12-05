s="asdddffnnje"
q=["a","s","d"]
hash=27*[0]

for ch in s:
    hash[ord(ch)-ord('a')]+=1
for ch in q:
    ascii=ord(ch)-ord('a')
    print (hash[ascii])
