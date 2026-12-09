import { closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

// Written by this process, so the file can be turned over while the service runs. Nothing
// here may take the service down: a log that cannot be written or rotated is output
// lost, no more.
export function logWriter(file: string, windows = false): { write(chunk: Buffer): void; close(): void } {
  mkdirSync(dirname(file), { recursive: true });
  let fd: number | undefined;
  let size = 0;
  const open = (): void => {
    // Windows PowerShell 5 assumes the ANSI code page for a BOM-less text file.
    // Claim creation exclusively so supervisors sharing a log cannot both prefix it.
    if (windows) {
      try {
        fd = openSync(file, 'ax');
        size = writeSync(fd, Buffer.from([0xef, 0xbb, 0xbf]));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    fd = openSync(file, 'a');
    size = fstatSync(fd).size;
  };
  const close = (): void => {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  };
  open();
  return {
    write(chunk) {
      try {
        if (fd === undefined) open();
        if (size > LOG_ROTATE_BYTES) {
          close();
          try {
            renameSync(file, `${file}.1`);
          } catch {
            // The same file goes on being written.
          }
          open();
          // A rotation that failed is tried again a whole file later, not on every line.
          if (size > LOG_ROTATE_BYTES) size = 0;
        }
        writeSync(fd!, chunk);
        size += chunk.length;
      } catch {
        // See above.
      }
    },
    close,
  };
}
