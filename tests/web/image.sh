#!/bin/bash
# Called by on_headset.sh: makes the files for image_test, and runs it.   image.sh PROGRAM FOLDER
P=$1; F=$2; rm -rf "$F"; mkdir -p "$F/folder"
python3 - "$F" <<'PY'
import struct, sys, zlib
d = sys.argv[1] + "/"
def png(name, w, h, bits=8, kind=2, row=None, cut=None):
    n = {0: 1, 2: 3, 6: 4}[kind] * bits
    row = row or bytes((x * 7 + 40) & 255 for x in range((w * n + 7) // 8))
    z = zlib.compressobj(9); data = b"".join(z.compress(b"\0" + row) for _ in range(h)) + z.flush()
    c = lambda t, b: struct.pack(">I", len(b)) + t + b + struct.pack(">I", zlib.crc32(t + b))
    b = b"\x89PNG\r\n\x1a\n" + c(b"IHDR", struct.pack(">IIBBBBB", w, h, bits, kind, 0, 0, 0)) + c(b"IDAT", data) + c(b"IEND", b"")
    open(d + name, "wb").write(b[:cut])
png("big.png", 3200, 2000); png("small.png", 40, 30, kind=6); png("sixteen.png", 60, 30, bits=16); png("cut.png", 800, 500, cut=900)
png("bomb.png", 60000, 60000, bits=1, kind=0, row=b"\0" * 7500)
open(d + "text.png", "w").write("not a picture"); open(d + "empty.png", "w")
open(d + "a.svg", "w").write('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#4a7"/><circle cx="150" cy="100" r="60" fill="#fff"/></svg>')
open(d + "leak.svg", "w").write('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="300" height="200"><text y="20">&x;</text><image xlink:href="http://127.0.0.1/x.png" width="9" height="9"/></svg>')
PY
ffmpeg -v error -y -f lavfi -i testsrc=s=3840x2160 -frames:v 1 "$F/photo.jpg"; ffmpeg -v error -y -f lavfi -i testsrc=s=320x200:d=1 "$F/a.gif"; ffmpeg -v error -y -f lavfi -i testsrc=s=500x300 -frames:v 1 "$F/a.webp"
# The same photo, held upright: only its EXIF says so.
python3 - "$F" <<'PY'
import struct, sys
b = open(sys.argv[1] + "/photo.jpg", "rb").read()
t = b"Exif\0\0" + b"II*\0" + struct.pack("<IHHHIHHI", 8, 1, 0x112, 3, 1, 6, 0, 0)
open(sys.argv[1] + "/turned.jpg", "wb").write(b[:2] + b"\xff\xe1" + struct.pack(">H", len(t) + 2) + t + b[2:])
PY
FILES=$F timeout -k 3 58 "$P"; r=$?
left=$(pgrep -c -f "glycin-thumbnailer -i file:///in"); [ "$left" = 0 ] || { echo "FAIL  $left decoders left"; r=1; }
rm -f "$F/bomb.png"; exit $r
