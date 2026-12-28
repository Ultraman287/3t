#!/bin/bash
# Fails when a tracked file holds something that belongs to a person: a private address, a home folder, a tailnet name, an
# e-mail address, a login or a recording.   tools/public_check.sh [WORDS]
#   WORDS   a file with words of your own that must not appear, one a line, such as names of your machines and projects.
#           Default tools/public_words.local, which git ignores.
# Made-up values are fine: 192.0.2.1, anything.example, desk.example.ts.net. A value that a test needs is listed below, one by one.
set -uo pipefail; cd "$(dirname "$0")/.."
export LC_ALL=C.UTF-8; echo x | grep -qP x && git grep -qP . -- README.md || { echo "public_check: needs grep and git with -P" >&2; exit 2; }
bad=0
OURS=(. ':!licences' ':!shim/include' ':!tools/public_check.sh')
look() { # look WHAT PATTERN [ALLOWED]: every match in every tracked file, but not those that ALLOWED matches as a whole
  local found; found=$(git grep -noIP -e "$2" -- "${OURS[@]}" | grep -vP "^[^:]+:[0-9]+:(${3:-(?!)})\$")
  [ -z "$found" ] || { bad=1; echo "== $1"; printf '%s\n' "$found" | cut -c1-200 | head -40; }
}
# The textbook addresses, which the tests of the pages' way out and of Tailscale have to refuse or take.
look "private addresses" '(?<![\d.])(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+(\.\d+)?(?![\d.]*\d)' \
  '10\.0\.0\.[01]|192\.168\.0\.0|192\.168\.1\.(1|2|4|5|9|20)|172\.16\.0\.[01]|172\.31\.255\.255|100\.64\.0\.[0-9]|100\.64\.0\.77|100\.64\.9|100\.64\.200\.1|100\.127\.255\.25[45]|100\.127\.9\.9|100\.100\.100\.(100|200)'
look "home folders" '(?i)(?<![\w.])(/home/|/Users/|[A-Z]:[\\/]+Users[\\/]+|/mnt/c/Users/)[A-Za-z0-9._-]+' '/home/(steamos|user)'
look "tailnet names" '(?i)[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net\b' '(?i)([a-z0-9-]+\.)*(example|tail1|tail1234)\.ts\.net|mac\.ts\.net'
look "e-mail addresses" '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}' '.*@([a-z0-9-]+\.)*example(\.com|\.org)?|.*@users\.noreply\.github\.com'
look "logins and keys" 'gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[\w-]{10,}|tskey-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{15,}\.[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY'
look "pairing codes" '#token=[A-Z0-9]{12}\b' '#token=(ABCDEFGHJKLM|ABCD2345WXYZ|SECRETSECRET)'
# A picture written in base64 begins with iVBORw0KGgo.
# Letters of both cases with digits among them, and long: not a name, not a hash in hex.
look "long random text" '(?<![\w/+-])(?=[\w+-]*[A-Z])(?=[\w+-]*[a-z])(?=(?:[\w+-]*\d){4})[\w+-]{32,}={0,2}(?![\w/+-])' 'iVBORw0KGgo.*'
words=${1:-tools/public_words.local}
if [ -f "$words" ]; then
  found=$(tr -d '\r' < "$words" | grep -v '^$' | git grep -nIiF -f - -- "${OURS[@]}"); [ -z "$found" ] || { bad=1; echo "== your own words"; printf '%s\n' "$found" | cut -c1-200 | head -40; }
fi
found=$(git ls-files | grep -iE '\.(wav|flac|mp3|ogg|opus|m4a|sock|pem|key|env|local)$|(^|/)(token|config|credentials)\.json$|\.trace$|\.log$' | grep -vE '^fixtures/|^tests/.*\.trace$')
[ -z "$found" ] || { bad=1; echo "== recordings, logins, logs"; printf '%s\n' "$found"; }
[ $bad = 0 ] && echo "nothing private found" || echo "Replace these, or list a made-up value in tools/public_check.sh." >&2
exit $bad
