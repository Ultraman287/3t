/** What a file really is, from its first bytes. The name and the type a server gives are not trusted. */
export interface Kind {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "text/html";
  extension: string;
  width?: number;
  height?: number;
}

export function kindOf(b: Buffer, expectPage: boolean): Kind | null {
  if (expectPage) return b.includes(0) ? null : { mime: "text/html", extension: "html" };
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { mime: "image/png", extension: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString("latin1", 0, 4) === "GIF8") return { mime: "image/gif", extension: "gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", extension: "jpg", ...jpegSize(b) };
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { mime: "image/webp", extension: "webp", ...webpSize(b) };
  return null;
}

function jpegSize(b: Buffer): { width?: number; height?: number } {
  for (let at = 2; at + 9 < b.length && b[at] === 0xff; ) {
    const marker = b[at + 1]!;
    // C0 to CF start a frame, except the tables C4, C8 and CC.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    at += 2 + b.readUInt16BE(at + 2);
  }
  return {};
}

function webpSize(b: Buffer): { width?: number; height?: number } {
  const chunk = b.toString("latin1", 12, 16);
  if (chunk === "VP8X" && b.length >= 30) return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8 " && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L" && b.length >= 25) {
    const bits = b.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return {};
}
