names = [l.strip() for l in open('/workspace/chats/7d2039c826af52e5a91bc7e1/workspace/localities.txt', encoding='utf-8') if l.strip()]
rest = [n for n in names if n != 'Florești']
seen = set(); uniq = []
for n in rest:
    if n not in seen:
        seen.add(n); uniq.append(n)
# sort using ICU-like: python's default unicode codepoint sort is close; use locale if available
import locale
try:
    locale.setlocale(locale.LC_ALL, 'ro_RO.UTF-8')
except Exception:
    pass
uniq.sort(key=locale.strxfrm)
lines = []
lines.append("// All localities (cities, towns, villages) in the Republic of Moldova from OpenStreetMap.")
lines.append("// Florești is always first; the rest are sorted alphabetically.")
lines.append("const OTHER_LOCALITIES = [")
# format 6 per line
chunk = []
for n in uniq:
    chunk.append(repr(n))
    if len(chunk) >= 6:
        lines.append("  " + ", ".join(chunk) + ",")
        chunk = []
if chunk:
    lines.append("  " + ", ".join(chunk) + ",")
lines.append("];")
lines.append("")
lines.append("export const MOLDOVA_CITIES = ['Florești', ...OTHER_LOCALITIES.sort((a, b) =>")
lines.append("  a.localeCompare(b, 'ro', { sensitivity: 'base' })")
lines.append("]);")
content = "\n".join(lines) + "\n"
with open('/workspace/chats/7d2039c826af52e5a91bc7e1/frontend/src/lib/moldovaCities.js', 'w', encoding='utf-8') as f:
    f.write(content)
print('count', len(uniq)+1)
