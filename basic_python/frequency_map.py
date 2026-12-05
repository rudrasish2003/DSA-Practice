#Dictionary to store the frequency of each element in a list
#TC--> O(n)
#SC--> O(n)
#Using a dictionary to store the frequency of each element in a list is an efficient way to count occurrences. The time complexity is O(n) because we iterate through the list once, and the space complexity is also O(n) since we may need to store each unique element in the dictionary.
# nums=[1,2,3,4,5,6,7,8,9,10,1,2,3,4,5]
# frequency_map={}
# for i in range(len(nums)):
#     if nums[i] in frequency_map:
#         frequency_map[nums[i]]+=1
#     else:
#         frequency_map[nums[i]]=1

     
# print (frequency_map[1])

#Using hashmap to store the frequency of each element in a list is an efficient way to count occurrences. The time complexity is O(n) because we iterate through the list once, and the space complexity is also O(n) since we may need to store each unique element in the hashmap.
nums=[1,2,3,4,5,6,7,8,9,10,1,2,3,4,5]
hashmap={}
n=len(nums)
for i in range(n):
    hashmap[nums[i]]=hashmap.get(nums[i],0)+1
print (hashmap[1])