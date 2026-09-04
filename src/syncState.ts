/**
 * Per-file sync state and a bounded event log for the daemon.
 *
 * Exists because "Live sync is active" used to be the entire observable state:
 * a patch that Studio never applied left disk and Studio silently divergent.
 * Every disk→Studio patch now lives here from send until ack (or failure), and
 * every Studio→disk write stamps a timestamp, so `azul status` can answer
 * "when did each direction last work, what is in flight, and what failed?"
 */

export type SyncDirection = "diskToStudio" | "studioToDisk";

export type FileSyncStatus = "synced" | "pending" | "failed";

export interface FileSyncState {
  guid: string;
  /** Path relative to the sync directory */
  filePath: string;
  status: FileSyncStatus;
  direction: SyncDirection;
  /** ISO timestamp of the last confirmed sync in either direction */
  lastSyncedAt?: string;
  /** ISO timestamp the current pending patch was sent */
  pendingSince?: string;
  /** Why the last patch failed, when status is "failed" */
  error?: string;
  /** ISO timestamp the failure was recorded */
  failedAt?: string;
}

export interface SyncEvent {
  at: string;
  kind: string;
  detail: string;
}

export interface DirectionStamp {
  at: string;
  filePath: string;
}

/**
 * One file the last snapshot could not reconcile: disk changed since the
 * daemon last wrote it AND Studio holds different content.
 */
export interface SnapshotConflictState {
  /** Path relative to the sync directory */
  filePath: string;
  /** Where the losing side's content was saved */
  quarantinePath: string | null;
  /** "preserved-disk": disk kept, Studio copy quarantined. "overwrote-disk": Studio won, disk copy backed up. */
  resolution: "preserved-disk" | "overwrote-disk";
  at: string;
}

export interface SyncSummary {
  trackedScripts: number;
  pendingPatches: { filePath: string; sentAt: string }[];
  failedPatches: { filePath: string; error: string; at: string }[];
  snapshotConflicts: SnapshotConflictState[];
  lastDiskToStudio: DirectionStamp | null;
  lastStudioToDisk: DirectionStamp | null;
  recentEvents: SyncEvent[];
}

const MAX_EVENTS = 200;
const SUMMARY_EVENT_COUNT = 50;

export class SyncStateTracker {
  private files = new Map<string, FileSyncState>();
  private events: SyncEvent[] = [];
  private lastDiskToStudio: DirectionStamp | null = null;
  private lastStudioToDisk: DirectionStamp | null = null;
  /** Unresolved conflicts from the most recent full snapshot, keyed by filePath */
  private snapshotConflicts = new Map<string, SnapshotConflictState>();

  public event(kind: string, detail: string): void {
    this.events.push({ at: new Date().toISOString(), kind, detail });
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
  }

  /** A Studio-originated change was written to disk */
  public recordStudioToDisk(guid: string, filePath: string): void {
    const at = new Date().toISOString();
    this.files.set(guid, {
      guid,
      filePath,
      status: "synced",
      direction: "studioToDisk",
      lastSyncedAt: at,
    });
    this.lastStudioToDisk = { at, filePath };
    // Studio pushed fresh content for this file: the old conflict is moot
    this.resolveConflict(filePath);
  }

  /** A disk change was sent to Studio; stays pending until the ack arrives */
  public recordPatchSent(guid: string, filePath: string): void {
    const at = new Date().toISOString();
    this.files.set(guid, {
      guid,
      filePath,
      status: "pending",
      direction: "diskToStudio",
      pendingSince: at,
      lastSyncedAt: this.files.get(guid)?.lastSyncedAt,
    });
    this.event("patchSent", filePath);
  }

  /** Studio confirmed (or rejected) a patch */
  public recordPatchResult(guid: string, ok: boolean, error?: string): void {
    const existing = this.files.get(guid);
    if (!existing) return;

    if (ok) {
      const at = new Date().toISOString();
      this.files.set(guid, {
        ...existing,
        status: "synced",
        pendingSince: undefined,
        error: undefined,
        failedAt: undefined,
        lastSyncedAt: at,
      });
      this.lastDiskToStudio = { at, filePath: existing.filePath };
      this.event("patchApplied", existing.filePath);
      // The disk version just landed in Studio: conflict resolved in disk's favor
      this.resolveConflict(existing.filePath);
    } else {
      this.recordPatchFailed(guid, existing.filePath, error ?? "Studio rejected the patch");
    }
  }

  /** A patch could not be delivered or was never acked */
  public recordPatchFailed(guid: string, filePath: string, error: string): void {
    const existing = this.files.get(guid);
    this.files.set(guid, {
      guid,
      filePath,
      status: "failed",
      direction: "diskToStudio",
      lastSyncedAt: existing?.lastSyncedAt,
      error,
      failedAt: new Date().toISOString(),
    });
    this.event("patchFailed", `${filePath}: ${error}`);
  }

  public forget(guid: string): void {
    this.files.delete(guid);
  }

  /** Full snapshot resets everything: disk was just rewritten from Studio */
  public resetAfterSnapshot(scriptCount: number): void {
    this.files.clear();
    const at = new Date().toISOString();
    this.lastStudioToDisk = { at, filePath: `(full snapshot, ${scriptCount} scripts)` };
    this.event("fullSnapshot", `${scriptCount} scripts`);
  }

  /** Replace the conflict list with what the latest snapshot found */
  public setSnapshotConflicts(
    conflicts: {
      relPath: string;
      quarantinePath: string | null;
      resolution: "preserved-disk" | "overwrote-disk";
    }[],
  ): void {
    this.snapshotConflicts.clear();
    const at = new Date().toISOString();
    for (const conflict of conflicts) {
      this.snapshotConflicts.set(conflict.relPath, {
        filePath: conflict.relPath,
        quarantinePath: conflict.quarantinePath,
        resolution: conflict.resolution,
        at,
      });
      this.event(
        "snapshotConflict",
        `${conflict.relPath} (${conflict.resolution})`,
      );
    }
  }

  /** A later sync settled this file; stop reporting its snapshot conflict */
  private resolveConflict(filePath: string): void {
    if (this.snapshotConflicts.delete(filePath)) {
      this.event("conflictResolved", filePath);
    }
  }

  public getSnapshotConflicts(): SnapshotConflictState[] {
    return [...this.snapshotConflicts.values()];
  }

  public getPendingPatches(): FileSyncState[] {
    return [...this.files.values()].filter((f) => f.status === "pending");
  }

  public getFailedPatches(): FileSyncState[] {
    return [...this.files.values()].filter((f) => f.status === "failed");
  }

  public summary(trackedScripts: number): SyncSummary {
    return {
      trackedScripts,
      pendingPatches: this.getPendingPatches().map((f) => ({
        filePath: f.filePath,
        sentAt: f.pendingSince ?? "",
      })),
      failedPatches: this.getFailedPatches().map((f) => ({
        filePath: f.filePath,
        error: f.error ?? "unknown",
        at: f.failedAt ?? "",
      })),
      snapshotConflicts: this.getSnapshotConflicts(),
      lastDiskToStudio: this.lastDiskToStudio,
      lastStudioToDisk: this.lastStudioToDisk,
      recentEvents: this.events.slice(-SUMMARY_EVENT_COUNT),
    };
  }
}
