/**
 * Prints the licences of everything the bundle contains, from the bundler's own list of files.
 *   node licences.mjs META.json WORK T3 COMMIT
 * Fails when a package has neither a licence file nor a licence name: then somebody has to look.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [meta, work, t3, commit] = process.argv.slice(2);
const bundle = Object.values(JSON.parse(readFileSync(meta, "utf8")).outputs)[0];
const packages = new Map();
for (const [file, { bytesInOutput }] of Object.entries(bundle.inputs)) {
  if (bytesInOutput === 0) continue;
  let dir = dirname(realpathSync(resolve(work, file)));
  while (dir !== dirname(dir) && !(existsSync(join(dir, "package.json")) && JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name)) dir = dirname(dir);
  if (dir.startsWith(realpathSync(work)) || dir === "/") continue;
  packages.set(dir, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
}

const own = realpathSync(t3);
const licenceIn = (dir) => readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).map((f) => readFileSync(join(dir, f), "utf8").trim()).join("\n\n");
const line = "-".repeat(80);
const blocks = [`This program contains parts of T3 Code, changed only by bundling.\nhttps://github.com/pingdotgg/t3code at ${commit}\nThis program is not made or endorsed by T3 Tools Inc.\n\n${licenceIn(own)}`];
for (const [dir, p] of [...packages].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
  if (dir.startsWith(own) && !dir.includes("node_modules")) continue;
  const text = licenceIn(dir);
  if (text === "" && !p.license) throw new Error(`no licence found for ${p.name}`);
  const author = typeof p.author === "object" ? p.author?.name : p.author;
  blocks.push(`${p.name} ${p.version}\n\n${text || `${p.license} licence${author ? `, ${author}` : ""}. The package holds no licence file.`}`);
}
console.log(blocks.join(`\n\n${line}\n\n`));
