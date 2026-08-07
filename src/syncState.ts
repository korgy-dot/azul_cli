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

export interface SyncSummary {
  trackedScripts: number;
  pendingPatches: { filePath: string; sentAt: string }[];
  failedPatches: { filePath: string; error: string; at: string }[];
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
      lastDiskToStudio: this.lastDiskToStudio,
      lastStudioToDisk: this.lastStudioToDisk,
      recentEvents: this.events.slice(-SUMMARY_EVENT_COUNT),
    };
  }
}
