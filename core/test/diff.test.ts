import assert from "node:assert/strict";
import { test } from "node:test";
import { readPatches } from "../src/diff.ts";
import { LIMITS } from "../src/protocol.ts";

const one = (text: string) => readPatches([{ text }]).files;

test("a patch becomes files: changed, added, deleted, renamed, binary, with counts and first lines", () => {
  const files = one(`diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,4 @@ function a() {
 keep
--- not a header
+\tnew
 keep

@@ -40 +40,2 @@
-x
+y
+z
\\ No newline at end of file
diff --git a/new.py b/new.py
new file mode 100644
--- /dev/null
+++ b/new.py
@@ -0,0 +1 @@
+print()
diff --git a/old b/old
deleted file mode 100644
--- a/old
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/one name.md b/two name.md
similarity index 100%
rename from one name.md
rename to two name.md
diff --git a/pic with space.png b/pic with space.png
index 1..2 100644
Binary files a/pic with space.png and b/pic with space.png differ
diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"
new file mode 100644
`);
  assert.deepEqual(files, [
    { path: "src/a.ts", what: "changed", added: 3, removed: 2, lines: "@10 10\n keep\n--- not a header\n+    new\n keep\n \n@40 40\n-x\n+y\n+z" },
    { path: "new.py", what: "added", added: 1, removed: 0, lines: "@0 1\n+print()" },
    { path: "old", what: "deleted", added: 0, removed: 1, lines: "@1 0\n-gone" },
    { path: "two name.md", from: "one name.md", what: "renamed", added: 0, removed: 0 },
    { path: "pic with space.png", what: "changed", added: 0, removed: 0, binary: true },
    { path: "café.txt", what: "added", added: 0, removed: 0 },
  ]);
});

test("large files, long lines and many files are cut and say so", () => {
  const big = `diff --git a/big b/big\n--- a/big\n+++ b/big\n@@ -0,0 +1,9000 @@\n${`+${"x".repeat(60)}\n`.repeat(9000)}`;
  const [file] = one(big);
  assert.ok(Buffer.byteLength(file!.lines!) <= LIMITS.diffText);
  assert.equal(file!.added, 9000);
  assert.equal(file!.cut! + file!.lines!.split("\n").length, 9001);
  assert.ok(one(`diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -0,0 +1 @@\n+${"y".repeat(5000)}\n`)[0]!.lines!.length < 500);
  const many = readPatches([{ text: big.repeat(300) }]);
  assert.equal(many.files.length, LIMITS.diffFiles);
  assert.equal(many.more, 100);
  assert.ok(many.files.reduce((n, f) => n + (f.lines?.length ?? 0), 0) <= LIMITS.diffTotal);
  assert.equal(many.files.at(-1)!.lines, undefined);
});

test("a patch that T3 cut says so, and files of a repository inside the project have their whole path", () => {
  const got = readPatches([{ under: "libs/x", text: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n-one\n+two\n\n[truncated]" }]);
  assert.equal(got.cut, true);
  assert.deepEqual(got.files, [{ path: "libs/x/a", what: "changed", added: 1, removed: 1, lines: "@1 1\n-one\n+two", cut: 0 }]);
});
