import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeSessionCwd, normalizeSessionCwds } from "../server/session-cwd.ts";

// CI runners may create symlinks; unprivileged Windows needs Developer Mode.
const symlinks = (() => {
  const dir = mkdtempSync(join(tmpdir(), "agy-link-"));
  try {
    symlinkSync(dir, join(dir, "link"));
    return {};
  } catch {
    return { skip: "symlink creation is not permitted here (Windows needs Developer Mode or admin)" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

const filesystem = (probe: (path: string) => { isDirectory(): boolean }) => ({
  lstat: probe,
  stat: probe,
});

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agy-cwd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  return { root, dir };
}

const specialDir = process.platform === "win32" ? "a+b #%&" : "a+b #?%&";
for (const name of ["中文项目", "space name", "café 🚀", specialDir, "中文/嵌套 项目"]) {
  test(`decodes one existing absolute directory: ${name}`, (t) => {
    const { root, dir } = fixture(t);
    const actual = dir(name);
    const encoded = join(root, name.split("/").map(encodeURIComponent).join("/"));
    assert.equal(normalizeSessionCwd(encoded), actual);
    assert.equal(normalizeSessionCwd(encoded.replace(/%[0-9A-F]{2}/g, (s) => s.toLowerCase())), actual);
    assert.equal(normalizeSessionCwd(actual), actual);
  });
}

test("existing literal percent directory wins even if decoded directory exists", (t) => {
  const { dir } = fixture(t);
  for (const name of ["literal%20name", "%E4%B8%AD", "%2520", "%ZZ", "percent%", "%2F", "%5C", "%00"]) {
    const actual = dir(name);
    if (!/^(?:%ZZ|percent%|%2F|%5C|%00)$/.test(name)) dir(decodeURIComponent(name));
    assert.equal(normalizeSessionCwd(actual), actual);
  }
});

test("decodes at most once, including file URLs", (t) => {
  const { root, dir } = fixture(t);
  const literal = dir("one%20pass");
  dir("one pass");
  assert.equal(normalizeSessionCwd(join(root, "one%2520pass")), literal);
  assert.equal(normalizeSessionCwd(pathToFileURL(literal).href), literal);
  dir("two passes");
  const missingIntermediate = join(root, "two%2520passes");
  assert.equal(normalizeSessionCwd(missingIntermediate), missingIntermediate);
});

test("keeps missing paths and files instead of claiming they are directories", (t) => {
  const { root, dir } = fixture(t);
  const absent = join(root, "absent%20directory");
  assert.equal(normalizeSessionCwd(absent), absent);
  writeFileSync(join(root, "decoded file"), "fixture");
  const encodedFile = join(root, "decoded%20file");
  assert.equal(normalizeSessionCwd(encodedFile), encodedFile);
  writeFileSync(join(root, "literal%20file"), "fixture");
  dir("literal file");
  const literalFile = join(root, "literal%20file");
  assert.equal(normalizeSessionCwd(literalFile), literalFile);
});

const linkType = process.platform === "win32" ? "junction" : undefined;
test("does not canonicalize existing symlinks", symlinks, (t) => {
  const { root, dir } = fixture(t);
  const actual = dir("target");
  const literalLink = join(root, "literal%20link");
  try {
    symlinkSync(actual, literalLink, linkType);
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("junction creation not permitted");
      return;
    }
    throw error;
  }
  dir("literal link");
  assert.equal(normalizeSessionCwd(literalLink), literalLink);
  const decodedLink = join(root, "decoded link");
  symlinkSync(actual, decodedLink, linkType);
  assert.equal(normalizeSessionCwd(join(root, "decoded%20link")), decodedLink);
});

test("preserves dangling literal symlinks instead of selecting another directory", symlinks, (t) => {
  const { root, dir } = fixture(t);
  const original = join(root, "literal%20link");
  try {
    symlinkSync(join(root, "missing-target"), original, linkType);
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("junction creation not permitted");
      return;
    }
    throw error;
  }
  dir("literal link");
  assert.equal(normalizeSessionCwd(original), original);
});

test("preserves pathless file URLs and converts explicit root/drive URLs per platform", () => {
  for (const url of ["file://", "file://localhost", "FILE://", "FILE://LOCALHOST"]) {
    unchangedWithoutStat(url, "linux");
    unchangedWithoutStat(url, "win32");
  }
  for (const url of ["file:/", "file:///", "file://localhost/", "FILE://LOCALHOST/"]) {
    assert.equal(normalizeSessionCwd(url, undefined, "linux"), "/");
    unchangedWithoutStat(url, "win32");
  }
  assert.equal(normalizeSessionCwd("file:///C:/a%20b", undefined, "win32"), "C:\\a b");
  assert.equal(normalizeSessionCwd("file://localhost/C:/a%20b", undefined, "win32"), "C:\\a b");
  assert.equal(normalizeSessionCwd("FILE:/C:/%E4%B8%AD%E6%96%87", undefined, "win32"), "C:\\中文");
});

test("converts explicit local file URLs with Node URL semantics", (t) => {
  const { root, dir } = fixture(t);
  for (const name of ["中文项目", "space name", specialDir, "literal%20name"]) {
    const actual = dir(name);
    const url = pathToFileURL(actual).href;
    assert.equal(normalizeSessionCwd(url), actual);
    assert.equal(normalizeSessionCwd(url.replace(/^file:/, "FILE:")), actual);
    assert.equal(normalizeSessionCwd(url.replace("file:///", "file://localhost/")), actual);
  }
  const missing = join(root, "missing directory");
  assert.equal(normalizeSessionCwd(pathToFileURL(missing).href), missing);
});

const noStat = () => { throw new Error("Unexpected filesystem lookup"); };
// Count calls as well: the normalizer intentionally catches filesystem errors.
function unchangedWithoutStat(input: string, platform?: NodeJS.Platform) {
  let calls = 0;
  assert.equal(
    normalizeSessionCwd(input, filesystem(() => { calls++; return noStat(); }), platform),
    input,
  );
  assert.equal(calls, 0);
}

test("leaves relative paths, other schemes and plain paths untouched", () => {
  for (const p of ["", "relative%20dir", "./%E4%B8%AD", "../space%20name", "~/space%20name", "https://example.test/a%20b", "/plain/中文/./dir", "/plain/a+b"]) {
    unchangedWithoutStat(p, "linux");
    unchangedWithoutStat(p, "win32");
  }
  unchangedWithoutStat("C:\\a%20b", "linux");
  for (const p of ["C:a%20b", "/a%20b", "\\a%20b", "\\\\.\\pipe\\a%20b", "\\\\?\\C:\\a%20b", "\\\\??\\C:\\a%20b", "\\\\host%20a\\share\\b"]) {
    unchangedWithoutStat(p, "win32");
  }
});

test("leaves malformed encoding and ambiguous file URLs untouched", () => {
  for (const p of ["/tmp/%", "/tmp/%ZZ", "/tmp/%E4%B8", "/tmp/%FF"]) {
    unchangedWithoutStat(p, "linux");
  }
  for (const p of ["C:\\tmp\\%", "C:\\tmp\\%ZZ", "C:\\tmp\\%E4%B8", "C:\\tmp\\%FF"]) {
    unchangedWithoutStat(p, "win32");
  }
  for (const url of ["file:relative", "file:///tmp/%ZZ", "file:///C:/tmp/%ZZ", "file://remote.test/tmp/name", "file:///tmp/a?query", "file:///tmp/a#fragment", "file:///tmp/a\\b", "file:///tmp/a\nb", "file:///tmp/space name"]) {
    unchangedWithoutStat(url, "linux");
    unchangedWithoutStat(url, "win32");
  }
});

test("never decodes separators, NULs or dot-segment traversal", () => {
  for (const name of ["a%2Fb", "a%2fb", "a%5Cb", "a%5cb", "a%00b", "a\0b", "%2e", "%2E%2e", ".%2e", "%2e."]) {
    unchangedWithoutStat(`/tmp/${name}/child`, "linux");
    unchangedWithoutStat(`file:///tmp/${name}/child`, "linux");
    unchangedWithoutStat(`C:\\tmp\\${name}\\child`, "win32");
    unchangedWithoutStat(`/C:/tmp/${name}/child`, "win32");
    unchangedWithoutStat(`file:///C:/tmp/${name}/child`, "win32");
  }
});

test("normalizes Windows URL-pathname cwds emitted by agy.exe (/C:/...)", () => {
  // Plain ASCII /C:/... converts without stat on win32, untouched on linux
  assert.equal(
    normalizeSessionCwd("/C:/Users/me/project", filesystem(() => noStat()), "win32"),
    "C:\\Users\\me\\project",
  );
  unchangedWithoutStat("/C:/Users/me/project", "linux");

  // Malformed encoding or backslash inside /C:/... stays untouched without stat
  for (const p of ["/C:/tmp/%ZZ", "/C:/tmp/%E4%B8", "/C:/tmp/a\\b"]) {
    unchangedWithoutStat(p, "win32");
  }

  // Encoded non-ASCII/space /C:/... probes literal Windows path first, then decoded Windows path
  const calls: string[] = [];
  const fs = {
    lstat(p: string) {
      calls.push(`lstat:${p}`);
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    stat(p: string) {
      calls.push(`stat:${p}`);
      return { isDirectory: () => true };
    },
  };
  assert.equal(
    normalizeSessionCwd("/C:/Users/me/%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC", fs, "win32"),
    "C:\\Users\\me\\中文 空格",
  );
  assert.deepEqual(calls, [
    "lstat:C:\\Users\\me\\%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC",
    "stat:C:\\Users\\me\\中文 空格",
  ]);

  // Existing literal percent directory wins over decoded directory
  const literalCalls: string[] = [];
  assert.equal(
    normalizeSessionCwd("/C:/Users/me/literal%20name", filesystem((p) => {
      literalCalls.push(p);
      return { isDirectory: () => true };
    }), "win32"),
    "C:\\Users\\me\\literal%20name",
  );
  assert.deepEqual(literalCalls, ["C:\\Users\\me\\literal%20name"]);
});

for (const [platform, input, expected] of [
  ["linux", "/fixture/space%20name", "/fixture/space name"],
  ["win32", "C:\\fixture\\space%20name", "C:\\fixture\\space name"],
] as const) {
  for (const code of ["EACCES", "EPERM", "EIO", "ENOTDIR"]) {
    test(`preserves original path on ${code} (${platform}), without probing decoded path`, () => {
      const calls: string[] = [];
      assert.equal(normalizeSessionCwd(input, filesystem((p) => {
        calls.push(p);
        throw Object.assign(new Error("fixture"), { code });
      }), platform), input);
      assert.deepEqual(calls, [input]);
    });
  }

  test(`candidate stat errors are contained and explicit ENOENT is required (${platform})`, () => {
    for (const error of [
      Object.assign(new Error("fixture"), { code: "EACCES" }),
      new Error("unknown"),
      null,
      undefined,
    ]) {
      const calls: string[] = [];
      assert.equal(normalizeSessionCwd(input, filesystem((p) => {
        calls.push(p);
        if (p === input) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        throw error;
      }), platform), input);
      assert.deepEqual(calls, [input, expected]);
      assert.equal(normalizeSessionCwd(input, filesystem(() => { throw error; }), platform), input);
    }
  });
}

for (const [platform, input, expected] of [
  ["linux", "/fixture/a%20b", "/fixture/a b"],
  ["win32", "C:\\fixture\\a%20b", "C:\\fixture\\a b"],
  ["win32", "C:/fixture/a%20b", "C:/fixture/a b"],
  ["win32", "\\\\server\\share\\a%20b", "\\\\server\\share\\a b"],
] as const) {
  test(`probes literal with lstat and decoded with stat (${platform}: ${input})`, () => {
    const calls: string[] = [];
    const fs = {
      lstat(p: string) {
        calls.push(`lstat:${p}`);
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      stat(p: string) {
        calls.push(`stat:${p}`);
        return { isDirectory: () => true };
      },
    };
    assert.equal(normalizeSessionCwd(input, fs, platform), expected);
    assert.deepEqual(calls, [`lstat:${input}`, `stat:${expected}`]);
  });
}

test("normalizes each distinct cwd once per event without mutating summaries", () => {
  const sessions = Object.freeze(Array.from({ length: 100 }, (_, i) => Object.freeze({
    cwd: i % 2 ? "/fixture/a%20b" : "",
    persistence: Object.freeze({ version: 1, data: { sessionId: `session-${i}` } }),
    title: `title %20 ${i}`,
    description: "description 中文",
    updatedAt: "2026-01-01T00:00:00Z",
  })));
  const calls: string[] = [];
  const result = normalizeSessionCwds(sessions, (cwd) => {
    calls.push(cwd);
    return cwd.replace("%20", " ");
  });
  assert.deepEqual(calls, ["", "/fixture/a%20b"]);
  result.forEach((session, i) => {
    assert.deepEqual(session, { ...sessions[i], cwd: i % 2 ? "/fixture/a b" : "" });
    assert.equal(session.persistence, sessions[i].persistence);
  });
  assert.equal(sessions[1].cwd, "/fixture/a%20b");
});

test("later session-list events recheck paths rather than reusing stale results", (t) => {
  const { root, dir } = fixture(t);
  const cwd = join(root, "new%20directory");
  const sessions = [{ cwd, persistence: { version: 1, data: { sessionId: "fixture" } } }];
  assert.equal(normalizeSessionCwds(sessions)[0].cwd, cwd);
  const decoded = dir("new directory");
  assert.equal(normalizeSessionCwds(sessions)[0].cwd, decoded);
  dir("new%20directory");
  assert.equal(normalizeSessionCwds(sessions)[0].cwd, cwd);
});
