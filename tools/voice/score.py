"""score.py corpus.tsv hyp.tsv : hyp lines are 'wav<TAB>text'. Prints WER, technical-term recall, and misses."""
import re, sys
def norm(s):
    s = s.lower().replace("-", " ").replace("’", "'")
    s = re.sub(r"[.,?!;:\"](?=\s|$)", "", s)
    s = re.sub(r"\bsummarize\b", "summarise", s)
    s = re.sub(r"\b300 ?ms\b", "300 millisecond", s).replace("three hundred", "300")
    return s.split()
def dist(a, b):
    p = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        q = [i]
        for j, y in enumerate(b, 1): q.append(min(p[j] + 1, q[-1] + 1, p[j - 1] + (x != y)))
        p = q
    return p[-1]
ref = {}
for l in open(sys.argv[1], encoding="utf-8"):
    i, _, r, *t = l.rstrip("\r\n").split("\t"); ref[i] = (r, [x for x in (t[0] if t else "").split(",") if x])
e = {"t": [0, 0], "g": [0, 0]}; hit = tot = 0; miss = {}; bad = []
for l in open(sys.argv[2], encoding="utf-8"):
    w, _, h = l.rstrip("\n").partition("\t"); i = w.split("/")[-1].split(".")[0]; r, terms = ref[i]
    d = dist(norm(r), norm(h)); k = {'c': 't', 'n': 'g'}.get(i[0], i[0]); e[k][0] += d; e[k][1] += len(norm(r))
    if d: bad.append((w.split("/")[-1], h))
    for t in terms:
        tot += 1
        if re.search(r"(?<!\w)" + re.escape(t) + r"(?!\w)", h): hit += 1
        else: miss[t] = miss.get(t, 0) + 1
print("WER technical %.1f%%  general %.1f%%  terms %d/%d (exact case)  missed %s" % (100*e["t"][0]/max(1,e["t"][1]), 100*e["g"][0]/max(1,e["g"][1]), hit, tot, miss))
if "-v" in sys.argv:
    for b in bad: print("  ", *b)
