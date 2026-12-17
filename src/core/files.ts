// Private files: directories 0700, files 0600, written whole (temporary file, then rename),
// and read only when they are plain files of this account that nobody else can read.

import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
  chmodSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export class UnsafeFileError extends Error {}
/** The new content is in place, but the directory could not be synced: it may not survive a crash. */
export class CommitUnknownError extends Error {}

const uid = () =>
  typeof process.getuid === "function" ? process.getuid() : undefined;

/** Creates the directory (0700) or tightens an existing one to 0700. Refuses a symlink. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory())
    throw new UnsafeFileError(
      `${dir} is not a directory (a symlink is refused)`,
    );
  const me = uid();
  if (me !== undefined && st.uid !== me)
    throw new UnsafeFileError(`${dir} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/** The content, or null when the file does not exist. Throws if it is not private. */
export function readPrivate(file: string): string | null {
  let st;
  try {
    st = lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (!st.isFile())
    throw new UnsafeFileError(
      `${file} is not a plain file (a symlink is refused)`,
    );
  const me = uid();
  if (me !== undefined && st.uid !== me)
    throw new UnsafeFileError(`${file} belongs to another user`);
  if (st.mode & 0o077)
    throw new UnsafeFileError(
      `${file} can be read by other users; run chmod 600 on it`,
    );
  return readFileSync(file, "utf8");
}

/**
 * Writes all of buf: a write may take fewer bytes than offered, so it goes on from where the
 * last one stopped. A write that takes nothing while bytes remain is an error.
 */
function writeAll(fd: number, buf: Uint8Array): void {
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0))
      throw Object.assign(
        new Error(`short write: ${off} of ${buf.length} bytes written`),
        { code: "EIO" },
      );
    off += n;
  }
}

/**
 * Writes the file whole, 0600. A failure before the rename (a short or failed write, sync
 * or close) leaves the old content and throws the error as it is; a failure after it (the
 * directory sync) throws CommitUnknownError, as the new content is in place but may not
 * survive a crash.
 */
export function writePrivate(file: string, content: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  // The first failure is the one reported; a later one in cleaning up is only a warning.
  let failed: { err: unknown } | undefined;
  try {
    writeAll(fd, Buffer.from(content, "utf8"));
    fsyncSync(fd);
  } catch (err) {
    failed = { err };
  }
  try {
    closeSync(fd);
  } catch (err) {
    if (failed) warn("closing the temporary file", err);
    else failed = { err };
  }
  if (failed) {
    quietly("removing the temporary file", () => rmSync(tmp, { force: true }));
    throw failed.err;
  }
  try {
    renameSync(tmp, file);
  } catch (err) {
    quietly("removing the temporary file", () => rmSync(tmp, { force: true }));
    throw err;
  }
  let unsynced: unknown;
  let dfd: number | undefined;
  try {
    dfd = openSync(dirname(file), "r");
    fsyncSync(dfd);
  } catch (err) {
    unsynced = err;
  }
  if (dfd !== undefined)
    try {
      closeSync(dfd);
    } catch (err) {
      if (unsynced === undefined) unsynced = err;
      else warn("closing the directory", err);
    }
  if (unsynced !== undefined)
    throw new CommitUnknownError(
      `${file} was written but not synced: ${(unsynced as Error).message}`,
    );
}

/** A failure that must not hide the outcome it follows: reported as a process warning. */
export function warn(what: string, err: unknown): void {
  process.emitWarning(
    `agent-courier: ${what} failed: ${(err as Error)?.message ?? String(err)}`,
  );
}

/** Runs a cleanup step; a failure becomes a warning. */
export function quietly(what: string, f: () => void): void {
  try {
    f();
  } catch (err) {
    warn(what, err);
  }
}
