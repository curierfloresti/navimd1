import urllib.request, urllib.parse, json, time
q = '[out:json][timeout:300];area["ISO3166-1"="MD"]->.a;(node["place"~"^(city|town|village|hamlet)$"](area.a););out tags;'
data = urllib.parse.urlencode({'data': q})
req = urllib.request.Request('https://overpass.openstreetmap.fr/api/interpreter', data=data.encode(), headers={'Content-Type':'application/x-www-form-urlencoded'})
print('requesting...')
resp = urllib.request.urlopen(req, timeout=300).read()
d = json.loads(resp)
names = set()
for e in d.get('elements', []):
    t = e.get('tags', {})
    n = t.get('name') or t.get('name:ro') or t.get('name:ru')
    if n:
        names.add(n.strip())
names = sorted(names, key=lambda x: x.lower())
print('count', len(names))
# write file
out = '/workspace/chats/7d2039c826af52e5a91bc7e1/workspace/localities.txt'
with open(out, 'w', encoding='utf-8') as f:
    for n in names:
        f.write(n + '\n')
print('written', out)
