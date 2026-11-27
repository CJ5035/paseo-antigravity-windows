import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderSessionSummary } from "@getpaseo/plugin/server/provider";

type StatPath = (path: string) => { isDirectory(): boolean };

const WINDOWS_DRIVE_ABS = /^[A-Za-z]:[\\/]/;
const WINDOWS_STRICT_UNC = /^\\\\(?![.?])[^\\/%?]+[\\/][^\\/%?]+[\\/]/;

function isSafeAbsolutePath(cwd: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32")
    return WINDOWS_DRIVE_ABS.test(cwd) || WINDOWS_STRICT_UNC.test(cwd);
  return path.posix.isAbsolute(cwd);
}

/** Normalize ACP session summaries only; never rewrite persistence or history. */
export function normalizeSessionCwd(
  cwd: string,
  fs: { lstat: StatPath; stat: StatPath } = { lstat: lstatSync, stat: statSync },
  platform: NodeJS.Platform = process.platform,
): string {
  const sep = platform === "win32" ? /[\\/]/ : "/";
  // Do not introduce separators, NULs, or encoded dot-segment traversal.
  // fileURLToPath alone does not reject %5C or %00 on POSIX.
  if (
    /%(?:2f|5c|00)/i.test(cwd) ||
    cwd.includes("\0") ||
    cwd.split(sep).some((segment) => {
      if (!/%2e/i.test(segment)) return false;
      const decoded = segment.replace(/%2e/gi, ".");
      return decoded === "." || decoded === "..";
    })
  )
    return cwd;

  if (/^file:/i.test(cwd)) {
    // A file URL is unambiguous: convert once, even if its directory has gone.
    // Reject relative/ambiguous URLs rather than letting URL parsing silently
    // strip controls, reinterpret backslashes, or discard query/fragment data.
    // An authority without a path (file:// or file://localhost) must not
    // silently become the root directory. Explicit file:/// is still valid on POSIX.
    if (
      !/^file:(?:\/(?!\/)|\/\/(?:localhost)?\/)/i.test(cwd) ||
      /[\\?#\u0000-\u0020]/.test(cwd)
    )
      return cwd;
    try {
      return fileURLToPath(cwd, { windows: platform === "win32" });
    } catch {
      return cwd;
    }
  }

  // agy on Windows can emit URL-pathname cwds like "/C:/Users/.../%E4%B8%AD%E6%96%87".
  const candidate =
    platform === "win32" && /^\/[A-Za-z]:\//.test(cwd) && !cwd.includes("\\")
      ? cwd.slice(1).replace(/\//g, "\\")
      : cwd;
  if (!isSafeAbsolutePath(candidate, platform)) return cwd;
  if (!candidate.includes("%")) return candidate;
  let decoded: string;
  try {
    decoded = decodeURIComponent(candidate);
  } catch {
    return cwd;
  }
  if (decoded === candidate) return candidate;

  // At most two synchronous probes per candidate preserve SDK event ordering,
  // not a time bound on slow mounts. Existing entries (including dangling
  // symlinks) win. Only ENOENT permits guessing; other errors are not absence.
  try {
    fs.lstat(candidate);
    return candidate;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return cwd;
  }
  try {
    return fs.stat(decoded).isDirectory() ? decoded : cwd;
  } catch {
    return cwd;
  }
}

/** Cache only within one event: later lists must observe filesystem changes. */
export function normalizeSessionCwds(
  sessions: readonly ProviderSessionSummary[],
  normalize: (cwd: string) => string = normalizeSessionCwd,
): ProviderSessionSummary[] {
  const cache = new Map<string, string>();
  return sessions.map((session) => {
    let cwd = cache.get(session.cwd);
    if (cwd === undefined) {
      cwd = normalize(session.cwd);
      cache.set(session.cwd, cwd);
    }
    return { ...session, cwd };
  });
}
