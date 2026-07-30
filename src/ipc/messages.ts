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
  | InstanceUpdatedMessage
  | ScriptChangedMessage
  | DeletedMessage
  | PingMessage
  | ClientDisconnect
  | PushConfigMessage
  | HandshakeMessageStudio
  | RunScriptResultMessage;

export interface BatchMessage {
  type: "batch";
  messages: StudioPayloadMessage[];
}

export type StudioMessage = StudioPayloadMessage | BatchMessage;

export interface FullSnapshotMessage {
  type: "fullSnapshot";
  data: InstanceData[];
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
}

export interface RunScriptResultMessage {
  type: "runScriptResult";
  data: ExecResult;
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
  | RunScriptMessage;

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
