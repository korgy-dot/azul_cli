import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { log } from "../util/log.js";

/**
 * Persistent record of what the daemon last wrote to each synced file.
 *
 * This is what makes a reconnect snapshot conflict-aware: without it, a
 * restarted daemon has no way to tell "disk still holds what we wrote" from
 * "disk moved while we were down", and the only available behavior is to
 * overwrite everything from Studio — which silently destroys work done on
 * disk while the daemon was down.
 *
 * Stored outside the sync directory (next to the daemon registry) so it is
 * never subject to orphan cleanup or file watching, and keyed by the sync
 * directory's path so multiple projects don't collide.
 */

interface ManifestFileEntry {
  /** sha256 hex of the content the daemon last wrote (or verified) */
  hash: string;
}

interface ManifestData {
  version: 1;
  syncDir: string;
  updatedAt: string;
  files: Record<string, ManifestFileEntry>;
}

/** Coalesce manifest writes: during import bursts every file write records here */
const SAVE_DEBOUNCE_MS = 1_000;

function getManifestRoot(): string {
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "azul", "manifests");
  }

  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "azul",
      "manifests",
    );
  }

  const configHome =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(configHome, "azul", "manifests");
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export class SyncManifest {
  private readonly filePath: string;
  private files = new Map<string, ManifestFileEntry>();
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(private readonly baseDir: string) {
    const canonical = path.resolve(baseDir).toLowerCase();
    const digest = createHash("sha256")
      .update(canonical)
      .digest("hex")
      .slice(0, 16);
    this.filePath = path.join(getManifestRoot(), `${digest}.json`);
    this.load();
  }

  /** Normalize an absolute file path into a manifest key */
  public keyFor(absolutePath: string): string {
    return path
      .relative(this.baseDir, path.resolve(absolutePath))
      .split(path.sep)
      .join("/");
  }

  /** Hash of the content last written to this path, if we ever wrote it */
  public getHash(absolutePath: string): string | undefined {
    return this.files.get(this.keyFor(absolutePath))?.hash;
  }

  public recordWrite(absolutePath: string, content: string): void {
    this.files.set(this.keyFor(absolutePath), { hash: hashContent(content) });
    this.scheduleSave();
  }

  public recordDelete(absolutePath: string): void {
    if (this.files.delete(this.keyFor(absolutePath))) {
      this.scheduleSave();
    }
  }

  /** Write pending changes to disk now (call on daemon shutdown) */
  public flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) {
      this.save();
    }
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as ManifestData;
      if (parsed && parsed.version === 1 && parsed.files) {
        for (const [key, entry] of Object.entries(parsed.files)) {
          if (entry && typeof entry.hash === "string") {
            this.files.set(key, { hash: entry.hash });
          }
        }
      }
    } catch {
      // No manifest yet (first run, or pre-manifest version of Azul): every
      // differing disk file will be treated as a potential conflict, which is
      // the safe direction to fail in.
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_DEBOUNCE_MS);
    // Never keep the process alive just to persist bookkeeping
    this.saveTimer.unref?.();
  }

  private save(): void {
    try {
      const data: ManifestData = {
        version: 1,
        syncDir: path.resolve(this.baseDir),
        updatedAt: new Date().toISOString(),
        files: Object.fromEntries(this.files),
      };
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(
        this.filePath,
        `${JSON.stringify(data, null, 2)}\n`,
        "utf8",
      );
      this.dirty = false;
    } catch (error) {
      // Losing the manifest costs conflict detection on the next restart, not
      // correctness of the current session — warn, don't fail.
      log.warn(`Could not persist sync manifest: ${error}`);
    }
  }
}
