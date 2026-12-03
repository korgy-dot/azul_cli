/**
 * Types for communication protocol between Studio and Daemon
 */

export type InstanceClassName =
  | "Script"
  | "LocalScript"
  | "ModuleScript"
  | "Folder"
  | "Model"
  | "Part"
  | "MeshPart"
  | "Tool"
  | "Configuration"
  | string; // Allow any Roblox class

/**
 * Represents a single instance in the DataModel
 */
export interface InstanceData {
  guid: string;
  className: InstanceClassName;
  name: string;
  path: string[]; // ["ReplicatedStorage", "Modules", "Foo"]
  parentGuid?: string | null; // parent instance GUID
  source?: string; // Only present for Script/LocalScript/ModuleScript
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  tags?: string[];
}

export interface SnapshotRequestOptions {
  includeProperties?: boolean;
  scriptsAndDescendantsOnly?: boolean;
}

/**
 * Messages from Studio → Daemon
 */
export type StudioPayloadMessage =
  | FullSnapshotMessage
  | SnapshotChunkMessage
  | InstanceUpdatedMessage
  | ScriptChangedMessage
  | DeletedMessage
  | PingMessage
  | ClientDisconnect
  | PushConfigMessage
  | HandshakeMessageStudio
  | RunScriptResultMessage
  | PatchAppliedMessage
  | FlushCompleteMessage
  | SourceReportMessage
  | StatusReportMessage
  | CreateInstanceResultMessage
  | CommitDraftsResultMessage
  | LogStreamMessage;

export interface BatchMessage {
  type: "batch";
  messages: StudioPayloadMessage[];
}

export type StudioMessage = StudioPayloadMessage | BatchMessage;

export interface FullSnapshotMessage {
  type: "fullSnapshot";
  data: InstanceData[];
}

/**
 * One slice of a snapshot the daemon asked for with `chunked: true`. The
 * IPC server reassembles the slices and hands handlers a plain fullSnapshot.
 */
export interface SnapshotChunkMessage {
  type: "snapshotChunk";
  data: InstanceData[];
  final: boolean;
}

export interface InstanceUpdatedMessage {
  type: "instanceUpdated";
  data: InstanceData;
}

export interface ScriptChangedMessage {
  type: "scriptChanged";
  data: {
    guid: string;
    path: string[];
    className: InstanceClassName;
    source: string;
  };
}

export interface DeletedMessage {
  type: "deleted";
  data: {
    guid: string;
  };
}

export interface PingMessage {
  type: "ping";
}

export interface ClientDisconnect {
  type: "clientDisconnect";
}

export interface PushConfigMessage {
  type: "pushConfig";
  config: PushConfig;
}

export interface HandshakeAckMessage {
  type: "handshakeAck";
}

export interface HandshakeMessageStudio {
  type: "handshakeStudio";
  /**
   * Which kind of session is connecting. Absent (old plugins) or "edit" is
   * the live-sync editing session; "play" is a lightweight connection from a
   * running playtest (F5 / Run) used for exec, log streaming, and `azul test`.
   */
  mode?: "edit" | "play";
  /** For play sessions: "server" | "client" | "unknown" (best effort) */
  context?: string;
}

/**
 * Console output streamed from a running playtest session (batched).
 */
export interface LogStreamMessage {
  type: "logStream";
  data: {
    context?: string;
    entries: { level: string; message: string }[];
    /** Entries dropped plugin-side because the batch buffer overflowed */
    dropped?: number;
  };
}

/**
 * A single captured output line emitted while an exec script ran in Studio
 */
export interface ExecLogEntry {
  level: "print" | "info" | "warn" | "error";
  message: string;
}

/**
 * A Roblox value encoded structurally by the plugin.
 *
 * Datatypes keep their fields under a `__type` tag rather than being
 * stringified, so `Vector3.new(1, 2, 3)` arrives as
 * `{ __type: "Vector3", x: 1, y: 2, z: 3 }` and an Instance arrives as
 * `{ __type: "Instance", path, class }`. Plain strings, numbers, booleans,
 * arrays, and string-keyed tables pass through as themselves.
 */
export type EncodedValue =
  | string
  | number
  | boolean
  | null
  | EncodedValue[]
  | { __type?: string; [key: string]: unknown };

/**
 * Result of running a script in Studio via `azul exec`
 */
export interface ExecResult {
  id: string;
  success: boolean;
  /**
   * Values returned by the script. Absent when the script returned nothing, or
   * when its return value exceeded the plugin's encoding budget (in which case
   * a warning is present in `logs` and `success` is still true).
   */
  results?: EncodedValue[];
  /** Error message + traceback when success is false */
  error?: string;
  logs: ExecLogEntry[];
  /** Execution time in seconds */
  duration: number;
  /**
   * True when the script never ran (e.g. the daemon shut down mid-request).
   * Lets the CLI exit 2 (transport failure) instead of 1 (script error).
   */
  transportFailure?: boolean;
}

export interface RunScriptResultMessage {
  type: "runScriptResult";
  data: ExecResult;
}

/**
 * Ack for a `patchScript`. The daemon treats a patch without one as failed
 * after a timeout, so a stalled disk→Studio sync is loud instead of silent.
 */
export interface PatchAppliedMessage {
  type: "patchApplied";
  data: {
    guid: string;
    ok: boolean;
    error?: string;
  };
}

/**
 * Plugin finished flushing its outbound queues in response to `flushRequest`.
 * Because the WebSocket is ordered, everything the plugin had queued arrives
 * before this message does.
 */
export interface FlushCompleteMessage {
  type: "flushComplete";
  data: { id: string };
}

/**
 * The live source of one script, for `azul diff`. `editorSource` is what the
 * Script Editor shows; `committedSource` is the instance's `.Source` — they
 * differ when the script has an uncommitted draft.
 */
export interface SourceReportMessage {
  type: "sourceReport";
  data: {
    id: string;
    guid: string;
    ok: boolean;
    editorSource?: string;
    committedSource?: string;
    hasDraft?: boolean;
    error?: string;
  };
}

/**
 * Plugin-side sync state, for `azul status`.
 */
export interface StatusReportMessage {
  type: "statusReport";
  data: {
    id: string;
    /** GetFullName() of scripts whose editor/draft text differs from the committed Source */
    drafts: string[];
    /** Studio→disk messages queued in the plugin but not yet sent */
    pendingOutbound: number;
  };
}

export interface CreateInstanceResultMessage {
  type: "createInstanceResult";
  data: {
    id: string;
    ok: boolean;
    guid?: string;
    error?: string;
  };
}

/**
 * Result of `azul commit`. Committing drafts programmatically is only possible
 * in Team Create sessions (DraftsService); outside one, `ok` is false with an
 * explanatory error.
 */
export interface CommitDraftsResultMessage {
  type: "commitDraftsResult";
  data: {
    id: string;
    ok: boolean;
    /** GetFullName() of every script whose draft was committed */
    committed: string[];
    /** Requested names that matched no draft */
    unmatched?: string[];
    error?: string;
  };
}

/**
 * Messages from Daemon → Studio
 */
export type DaemonMessage =
  | PatchScriptMessage
  | RequestSnapshotMessage
  | PongMessage
  | DaemonDisconnectMessage
  | ErrorMessage
  | BuildSnapshotMessage
  | RequestPushConfigMessage
  | PushSnapshotMessage
  | HandshakeAckMessage
  | RunScriptMessage
  | FlushRequestMessage
  | ReadSourceMessage
  | StatusRequestMessage
  | CreateInstanceMessage
  | CommitDraftsMessage;

/**
 * Ask the plugin to commit uncommitted script drafts (Team Create). With no
 * `names`, every draft is committed; otherwise only drafts whose GetFullName()
 * or Name matches an entry.
 */
export interface CommitDraftsMessage {
  type: "commitDrafts";
  id: string;
  names?: string[];
}

/** Ask the plugin to flush its outbound queues now and reply with flushComplete */
export interface FlushRequestMessage {
  type: "flushRequest";
  id: string;
}

/** Ask the plugin for a script's live editor + committed source */
export interface ReadSourceMessage {
  type: "readSource";
  id: string;
  guid: string;
}

/** Ask the plugin for its sync state (drafts, queued outbound messages) */
export interface StatusRequestMessage {
  type: "statusRequest";
  id: string;
}

/** Create an instance in Studio (used by `azul new`); parents are created as Folders */
export interface CreateInstanceMessage {
  type: "createInstance";
  id: string;
  /** Full path including the new instance's name, e.g. ["ReplicatedStorage","Modules","Foo"] */
  path: string[];
  className: string;
  /** ChangeHistory waypoint name (default "azul new") */
  waypoint?: string;
}

export interface RunScriptMessage {
  type: "runScript";
  /** Correlation id echoed back in runScriptResult */
  id: string;
  /** Luau source to run in Studio (edit mode, plugin security context) */
  source: string;
  /** Chunk name used in error messages/tracebacks */
  chunkName?: string;
  /** JSON value passed to the script as its vararg: `local args = ...` */
  args?: unknown;
  /** ChangeHistory waypoint name recorded after the run (default "azul exec") */
  waypoint?: string;
}

export interface PatchScriptMessage {
  type: "patchScript";
  guid: string;
  source: string;
}

export interface RequestSnapshotMessage {
  type: "requestSnapshot";
  options?: SnapshotRequestOptions;
  /** The daemon accepts snapshotChunk replies (old plugins ignore this) */
  chunked?: boolean;
}

export interface PongMessage {
  type: "pong";
}

export interface DaemonDisconnectMessage {
  type: "daemonDisconnect";
}

export interface ErrorMessage {
  type: "error";
  message: string;
}

export interface BuildSnapshotMessage {
  type: "buildSnapshot";
  data: InstanceData[];
  destructive?: boolean;
}

export interface RequestPushConfigMessage {
  type: "requestPushConfig";
}

export interface PushSnapshotMessage {
  type: "pushSnapshot";
  mappings: PushSnapshotMapping[];
}

export interface PushSnapshotMapping {
  destination: string[];
  destructive?: boolean;
  instances: InstanceData[];
}

export interface PushConfig {
  mappings: PushConfigMapping[];
  port?: number;
  debugMode?: boolean;
  deleteOrphansOnConnect?: boolean;
}

export interface PushConfigMapping {
  source: string;
  destination: string[];
  destructive?: boolean;
  rojoMode?: boolean;
  fromSourcemap?: string;
}
