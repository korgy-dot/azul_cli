import * as fs from "fs";
import * as path from "path";
import { TreeNode } from "./treeManager.js";
import { config } from "../config.js";
import { log } from "../util/log.js";
import { SyncManifest, hashContent } from "./manifest.js";

/**
 * Mapping of GUID to file path
 */
export interface FileMapping {
  guid: string;
  filePath: string;
  className: string;
}

/** What to do when a snapshot wants to overwrite a file that changed on disk */
export type SnapshotConflictPolicy = "preserve" | "overwrite";

export interface SnapshotWriteOptions {
  conflictPolicy: SnapshotConflictPolicy;
  /** Directory (outside the sync dir) where the losing version is saved */
  conflictDir: string;
}

export interface SnapshotConflict {
  /** Absolute path of the conflicted file in the sync directory */
  filePath: string;
  /** Path relative to the sync directory */
  relPath: string;
  /** Where the losing side's content was saved, null if that write failed */
  quarantinePath: string | null;
  /** "preserved-disk": disk kept, Studio version quarantined. "overwrote-disk": Studio won, disk version backed up. */
  resolution: "preserved-disk" | "overwrote-disk";
}

/**
 * Handles writing the virtual tree to the filesystem
 */
export class FileWriter {
  private baseDir: string;
  private fileMappings: Map<string, FileMapping> = new Map();
  private pathToGuid: Map<string, string> = new Map(); // Reverse index for O(1) path lookups
  /** Persisted record of what was last written per file, for conflict detection across restarts */
  private manifest: SyncManifest;

  constructor(baseDir: string = config.syncDir) {
    this.baseDir = path.resolve(baseDir);
    this.ensureDirectory(this.baseDir);
    this.manifest = new SyncManifest(this.baseDir);
  }

  /**
   * Write all script nodes to the filesystem.
   *
   * When `snapshot` options are given, files whose on-disk content changed
   * since the daemon last wrote them are treated as conflicts instead of being
   * silently overwritten; the returned list is every conflict encountered.
   */
  public writeTree(
    nodes: Map<string, TreeNode>,
    snapshot?: SnapshotWriteOptions,
  ): SnapshotConflict[] {
    log.info("Writing tree to filesystem...");

    // Clear existing mappings
    this.fileMappings.clear();
    this.pathToGuid.clear();

    // Collect all script nodes for batch writing
    const scriptNodes: TreeNode[] = [];
    for (const node of nodes.values()) {
      if (this.isScriptNode(node)) {
        scriptNodes.push(node);
      }
    }

    const conflicts = this.writeBatch(scriptNodes, snapshot);

    log.success(`Wrote ${this.fileMappings.size} scripts to filesystem`);
    return conflicts;
  }

  /**
   * Write multiple scripts in a batch for improved I/O efficiency
   */
  public writeBatch(
    nodes: TreeNode[],
    snapshot?: SnapshotWriteOptions,
  ): SnapshotConflict[] {
    const conflicts: SnapshotConflict[] = [];

    // Pre-compute all file paths and collect writes
    const writes: { node: TreeNode; filePath: string; dirPath: string }[] = [];
    const dirsToCreate = new Set<string>();
    const batchPathToGuid = new Map<string, string>();

    for (const node of nodes) {
      if (!this.isScriptNode(node) || node.source === undefined) continue;
      const filePath = this.getFilePathWithCollisionMap(node, batchPathToGuid);
      if (!this.isInsideBaseDir(filePath)) {
        log.error(
          `Refusing to write outside the sync directory: ${filePath} (instance "${node.path.join("/")}")`,
        );
        continue;
      }
      const dirPath = path.dirname(filePath);
      writes.push({ node, filePath, dirPath });
      dirsToCreate.add(dirPath);
      batchPathToGuid.set(path.resolve(filePath), node.guid);
    }

    // Batch create all directories first (sorted by depth to ensure parents exist)
    const sortedDirs = Array.from(dirsToCreate).sort(
      (a, b) => a.length - b.length,
    );
    for (const dir of sortedDirs) {
      try {
        this.ensureDirectory(dir);
      } catch (error) {
        // The writes below fail and are reported per file
        log.error(`Failed to create directory ${dir}:`, error);
      }
    }

    for (const { node, filePath } of writes) {
      try {
        const incoming = node.source!;
        const recordMapping = (): void => {
          this.fileMappings.set(node.guid, {
            guid: node.guid,
            filePath: filePath,
            className: node.className,
          });
          this.pathToGuid.set(path.resolve(filePath), node.guid);
        };

        if (snapshot) {
          let existing: string | null = null;
          try {
            existing = fs.readFileSync(filePath, "utf-8");
          } catch {
            existing = null;
          }

          if (existing !== null && existing === incoming) {
            // Identical content: nothing to write, just keep the books current
            recordMapping();
            this.manifest.recordWrite(filePath, incoming);
            continue;
          }

          if (existing !== null) {
            const lastWritten = this.manifest.getHash(filePath);
            const diskHash = hashContent(existing);

            if (lastWritten !== diskHash) {
              // Disk moved since the daemon last wrote this file (or we have
              // no record of ever writing it): this is a conflict, and a sync
              // tool must never pick a winner silently.
              const relPath = this.getRelativePath(filePath);

              if (snapshot.conflictPolicy === "overwrite") {
                const backupPath = this.writeConflictCopy(
                  snapshot.conflictDir,
                  relPath,
                  existing,
                );
                fs.writeFileSync(filePath, incoming, "utf-8");
                this.manifest.recordWrite(filePath, incoming);
                recordMapping();
                conflicts.push({
                  filePath,
                  relPath,
                  quarantinePath: backupPath,
                  resolution: "overwrote-disk",
                });
              } else {
                // Keep disk; quarantine Studio's version. The manifest keeps
                // its old record so the file stays flagged until resolved.
                const quarantinePath = this.writeConflictCopy(
                  snapshot.conflictDir,
                  relPath,
                  incoming,
                );
                recordMapping();
                conflicts.push({
                  filePath,
                  relPath,
                  quarantinePath,
                  resolution: "preserved-disk",
                });
              }
              continue;
            }
          }
        }

        fs.writeFileSync(filePath, incoming, "utf-8");
        this.manifest.recordWrite(filePath, incoming);
        recordMapping();

        log.script(this.getRelativePath(filePath), "updated");
      } catch (error) {
        log.error(`Failed to write script ${filePath}:`, error);
      }
    }

    return conflicts;
  }

  /**
   * Save the losing side of a snapshot conflict under conflictDir, mirroring
   * the file's sync-dir-relative path. Returns null if the copy failed.
   */
  private writeConflictCopy(
    conflictDir: string,
    relPath: string,
    content: string,
  ): string | null {
    try {
      const target = path.join(conflictDir, relPath);
      this.ensureDirectory(path.dirname(target));
      fs.writeFileSync(target, content, "utf-8");
      return target;
    } catch (error) {
      log.error(`Failed to save conflict copy for ${relPath}:`, error);
      return null;
    }
  }

  /**
   * A disk→Studio patch was confirmed: the file's current content is now the
   * shared truth, so remember it as "last written" for conflict detection.
   */
  public recordSyncedContent(guid: string, source: string): void {
    const mapping = this.fileMappings.get(guid);
    if (mapping) {
      this.manifest.recordWrite(mapping.filePath, source);
    }
  }

  /** Whether the manifest says we last wrote exactly this content to this path */
  public wasLastWrittenContent(filePath: string, content: string): boolean {
    const recorded = this.manifest.getHash(filePath);
    return recorded !== undefined && recorded === hashContent(content);
  }

  /** Forget a path in the manifest (used when orphan cleanup removes a file) */
  public forgetManifestEntry(filePath: string): void {
    this.manifest.recordDelete(filePath);
  }

  /** Persist any pending manifest changes (call on daemon shutdown) */
  public flushManifest(): void {
    this.manifest.flush();
  }

  /**
   * Write or update a single script
   */
  public writeScript(node: TreeNode): string | null {
    if (!this.isScriptNode(node)) {
      return null;
    }

    // Allow empty-string sources on new scripts; only skip if source is truly undefined
    if (node.source === undefined) {
      return null;
    }

    const existingMapping = this.fileMappings.get(node.guid);
    const filePath = this.getFilePath(node);

    if (!this.isInsideBaseDir(filePath)) {
      log.error(
        `Refusing to write outside the sync directory: ${filePath} (instance "${node.path.join("/")}")`,
      );
      return null;
    }

    const dirPath = path.dirname(filePath);
    const previousPath = existingMapping?.filePath;
    const pathChanged = previousPath && previousPath !== filePath;

    try {
      // Inside the try: mkdir throws on over-long or file-shadowed paths
      this.ensureDirectory(dirPath);
      fs.writeFileSync(filePath, node.source, "utf-8");
      this.manifest.recordWrite(filePath, node.source);

      // If the target path changed for this guid, remove the old file to avoid stale copies
      if (
        pathChanged &&
        previousPath &&
        this.isInsideBaseDir(previousPath) &&
        fs.existsSync(previousPath)
      ) {
        fs.unlinkSync(previousPath);
        this.pathToGuid.delete(path.resolve(previousPath));
        this.manifest.recordDelete(previousPath);
        this.cleanupParentsIfEmpty(path.dirname(previousPath));
      }

      // Update mapping and reverse index
      this.fileMappings.set(node.guid, {
        guid: node.guid,
        filePath: filePath,
        className: node.className,
      });
      this.pathToGuid.set(path.resolve(filePath), node.guid);

      log.script(this.getRelativePath(filePath), "updated");
      return filePath;
    } catch (error) {
      log.error(`Failed to write script ${filePath}:`, error);
      return null;
    }
  }

  /**
   * Delete a script file
   */
  public deleteScript(guid: string): boolean {
    const mapping = this.fileMappings.get(guid);
    if (!mapping) {
      return false;
    }

    try {
      const deleted = this.deleteFilePathInternal(mapping.filePath);
      this.fileMappings.delete(guid);
      this.pathToGuid.delete(path.resolve(mapping.filePath));
      return deleted;
    } catch (error) {
      log.error(`Failed to delete script ${mapping.filePath}:`, error);
      return false;
    }
  }

  /**
   * Delete a script file by path even if the mapping is missing
   */
  public deleteFilePath(filePath: string): boolean {
    try {
      return this.deleteFilePathInternal(filePath);
    } catch (error) {
      log.error(`Failed to delete script ${filePath}:`, error);
      return false;
    }
  }

  /**
   * Get the filesystem path for a node
   */
  public getFilePath(node: TreeNode): string {
    return this.getFilePathWithCollisionMap(node);
  }

  /**
   * Get the filesystem path for a node, with optional collision map for batch operations
   */
  private getFilePathWithCollisionMap(
    node: TreeNode,
    batchCollisionMap?: Map<string, string>,
  ): string {
    // Build the path from the node's hierarchy. For scripts, we only use the parent path
    // as directories, then add the script file name. This prevents creating an extra
    // folder named after the script itself.
    const parts: string[] = [];

    const dirSegments = this.isScriptNode(node)
      ? node.path.slice(0, Math.max(0, node.path.length - 1))
      : node.path;

    for (const segment of dirSegments) {
      parts.push(this.sanitizeName(segment));
    }

    // If this is a script, add the script name as a file
    if (this.isScriptNode(node)) {
      const scriptName = this.getScriptFileName(node);
      parts.push(scriptName);
    }

    const desiredPath = path.join(this.baseDir, ...parts);
    const normalizedDesiredPath = path.resolve(desiredPath);

    // Check for collisions in both the persistent mappings and the batch collision map
    const existingGuid = this.pathToGuid.get(normalizedDesiredPath);
    const batchGuid = batchCollisionMap?.get(normalizedDesiredPath);
    const collision = existingGuid || batchGuid;

    // If another GUID already owns this path, disambiguate using a stable suffix
    if (collision && collision !== node.guid) {
      const uniqueName = this.getDisambiguatedScriptFileName(node);
      const uniqueParts = [...parts.slice(0, -1), uniqueName];
      return path.join(this.baseDir, ...uniqueParts);
    }

    return desiredPath;
  }

  /**
   * Get the appropriate filename for a script node
   */
  private getScriptFileName(node: TreeNode): string {
    const ext = config.scriptExtension;

    // If the script has the same name as its parent, use init pattern
    // const parentName = node.path[node.path.length - 2]; // 2 to get parent
    // if (node.name === parentName) {
    //   log.info(
    //     `Using init file pattern for script ${node.name} because it matches its parent directory name (${parentName}).`
    //   );
    //   return `init${ext}`;
    // }

    let name = this.sanitizeName(node.name);

    if (node.className === "Script") {
      name = `${name}.server`;
    } else if (node.className === "LocalScript") {
      name = `${name}.client`;
    } else if (node.className === "ModuleScript") {
      if (config.suffixModuleScripts) {
        name = `${name}.module`;
      }
    }

    return `${name}${ext}`;
  }

  /**
   * Keep Script/LocalScript suffixes when disambiguating collisions.
   */
  private getDisambiguatedScriptFileName(node: TreeNode): string {
    const baseFileName = this.getScriptFileName(node);
    const ext = config.scriptExtension;
    const guidSuffix = `__${node.guid.slice(0, 8)}`;

    if (!baseFileName.endsWith(ext)) {
      return `${baseFileName}${guidSuffix}`;
    }

    const stem = baseFileName.slice(0, -ext.length);
    const classSuffixMatch = stem.match(/(\.(?:server|client|module))$/);
    if (classSuffixMatch) {
      const classSuffix = classSuffixMatch[1];
      const rawName = stem.slice(0, -classSuffix.length);
      return `${rawName}${guidSuffix}${classSuffix}${ext}`;
    }

    return `${stem}${guidSuffix}${ext}`;
  }

  /**
   * Sanitize a name for use in filesystem.
   *
   * Instance names come from Studio and are fully attacker-controlled when a
   * place or model is untrusted, so a name must never be able to introduce a
   * new path segment ("a/b") or walk upwards ("..").
   */
  private sanitizeName(name: string): string {
    const cleaned = name
      // Invalid filename characters, path separators, and control characters
      .replace(/[<>:"|?*/\\]/g, "_")
      .replace(/[\u0000-\u001f\u007f]/g, "_")
      // Trailing dots and spaces are stripped by Windows, which would turn
      // "Foo." into "Foo" after the containment check had already passed
      .replace(/[. ]+$/, "");

    // "." and ".." are traversal, not names
    if (cleaned === "" || cleaned === "." || cleaned === "..") {
      return "_";
    }

    return cleaned;
  }

  /**
   * Whether a path stays inside the sync directory.
   * Defense in depth behind sanitizeName: nothing is written or deleted outside baseDir.
   */
  private isInsideBaseDir(targetPath: string): boolean {
    const relative = path.relative(this.baseDir, path.resolve(targetPath));
    return (
      relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    );
  }

  /**
   * Check if a node is a script
   */
  private isScriptNode(node: TreeNode): boolean {
    return (
      node.className === "Script" ||
      node.className === "LocalScript" ||
      node.className === "ModuleScript"
    );
  }

  /**
   * Ensure a directory exists
   */
  private ensureDirectory(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  /**
   * Internal helper to remove a file and clean mapping
   */
  private deleteFilePathInternal(filePath: string): boolean {
    const normalized = path.resolve(filePath);

    if (!this.isInsideBaseDir(normalized)) {
      log.error(`Refusing to delete outside the sync directory: ${normalized}`);
      return false;
    }

    if (fs.existsSync(normalized)) {
      fs.unlinkSync(normalized);
      log.script(this.getRelativePath(normalized), "deleted");
    }
    this.manifest.recordDelete(normalized);

    const guid = this.pathToGuid.get(normalized);
    if (guid) {
      this.fileMappings.delete(guid);
      this.pathToGuid.delete(normalized);
    }

    return true;
  }

  /**
   * Get path relative to base directory
   */
  private getRelativePath(filePath: string): string {
    return path.relative(this.baseDir, filePath);
  }

  /**
   * Get file mapping by GUID
   */
  public getMapping(guid: string): FileMapping | undefined {
    return this.fileMappings.get(guid);
  }

  /**
   * Get GUID by file path
   */
  public getGuidByPath(filePath: string): string | undefined {
    return this.pathToGuid.get(path.resolve(filePath));
  }

  /**
   * Get all file mappings
   */
  public getAllMappings(): Map<string, FileMapping> {
    return this.fileMappings;
  }

  /**
   * Get the base directory
   */
  public getBaseDir(): string {
    return this.baseDir;
  }

  /**
   * Clean up empty directories
   */
  public cleanupEmptyDirectories(): void {
    this.cleanupEmptyDirsRecursive(this.baseDir);
  }

  private cleanupEmptyDirsRecursive(dirPath: string): boolean {
    if (!fs.existsSync(dirPath)) {
      return false;
    }

    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    // Recursively check subdirectories
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subPath = path.join(dirPath, entry.name);
        this.cleanupEmptyDirsRecursive(subPath);
      }
    }

    // Check if directory is now empty
    const updatedEntries = fs.readdirSync(dirPath);
    if (updatedEntries.length === 0 && dirPath !== this.baseDir) {
      fs.rmdirSync(dirPath);
      return true;
    }

    return false;
  }

  /**
   * Walk up from a directory and remove empty parents until baseDir is reached.
   */
  private cleanupParentsIfEmpty(startDir: string): void {
    let current = path.resolve(startDir);

    // isInsideBaseDir is false for baseDir itself, which also terminates the walk
    while (this.isInsideBaseDir(current)) {
      const entries = fs.existsSync(current)
        ? fs.readdirSync(current, { withFileTypes: true })
        : [];

      if (entries.length === 0) {
        fs.rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    }
  }
}
