import fs from 'node:fs';
import path from 'node:path';

import type {
  SerializedTurnNoteLedger,
  TurnNoteLedgerStore,
} from './turn-notes.js';

let tmpSeq = 0;

/**
 * Atomic file-backed persistence for a session's `TurnNoteLedger`.
 *
 * Writes via unique sibling temp file + rename so crashes never leave a
 * half-written JSON file. Every read or write failure is tolerated (fail-open):
 * a missing or unreadable ledger simply causes the next query to send full
 * notes, which is always safe.
 */
export function createFileTurnNoteLedgerStore(
  filePath: string,
  onWarn?: (message: string) => void,
): TurnNoteLedgerStore {
  return {
    load(): unknown | null {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw) as unknown;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return null;
        }
        onWarn?.(
          `Failed to load turn-notes ledger at ${filePath} (failing open): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return null;
      }
    },

    save(snapshot: SerializedTurnNoteLedger | null): void {
      if (snapshot === null) {
        try {
          fs.unlinkSync(filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            onWarn?.(
              `Failed to remove turn-notes ledger at ${filePath}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        return;
      }

      const dir = path.dirname(filePath);
      const tmpPath = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tmpPath, JSON.stringify(snapshot), {
          encoding: 'utf8',
          mode: 0o600,
        });
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          /* ignore cleanup failure */
        }
        onWarn?.(
          `Failed to persist turn-notes ledger at ${filePath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    },
  };
}
