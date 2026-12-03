// Tests that exercise POSIX-only behavior skip on Windows with a stated reason; every
// other test must pass there (see .github/workflows/windows.yml). Grep "posixOnly(" for
// the full list.
export const posixOnly = (reason: string) =>
  process.platform === "win32" ? { skip: `POSIX-only: ${reason}` } : {};
