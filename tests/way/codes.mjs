// Makes fixtures/qr/*.txt with T3's own encoder (packages/shared/src/qrCode.ts), the one its Settings and `t3 pair` draw with.
//   node tests/way/codes.mjs T3_REPO
// The first line of a file is the text, the rest is the code, one character per module. All links are invented.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { QrCode } = await import(pathToFileURL(`${process.argv[2]}/packages/shared/src/qrCode.ts`).href);
const token = "ABCDEFGHJKLM";
const codes = {
  lan: `http://192.168.1.20:3773/pair#token=${token}`,
  tailnet: `https://desk.tail1234.ts.net/pair#token=${token}`,
  hosted: `https://app.t3.codes/pair?host=https%3A%2F%2Fdesk.tail1234.ts.net%2F#token=${token}`,
  app: `t3code://pair?pairingUrl=${encodeURIComponent(`http://192.168.1.20:3773/pair#token=${token}`)}`,
  other: "https://example.com/menu",
};
for (const [name, text] of Object.entries(codes)) {
  const c = QrCode.encodeText(text, QrCode.Ecc.MEDIUM);
  const rows = Array.from({ length: c.size }, (_, y) => Array.from({ length: c.size }, (_, x) => (c.getModule(x, y) ? "#" : ".")).join(""));
  writeFileSync(new URL(`../../fixtures/qr/${name}.txt`, import.meta.url), `${[text, ...rows].join("\n")}\n`);
}
