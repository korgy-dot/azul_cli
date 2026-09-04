import * as fs from "fs";
import * as path from "path";
import { TreeNode } from "../fs/treeManager.js";
import { FileMapping } from "../fs/fileWriter.js";
import { config } from "../config.js";
import { log } from "../util/log.js";

/**
 * Rojo-compatible sourcemap tree structure
 */
interface SourcemapNode {
  name: string;
  className: string;
  guid?: string;
  filePaths?: string[];
  children?: SourcemapNode[];
}

interface SourcemapRoot {
  name: string;
  className: string;
  children: SourcemapNode[];
}

/**
 * How long to coalesce sourcemap writes. The first write after a quiet period
 * goes to disk immediately; further writes inside the window only update the
 * in-memory tree and are flushed once at the end. Without this, a batch of N
 * changes from Studio rewrote the entire sourcemap.json N times — at large
 * sourcemap sizes (e.g. after `azul pack`) that is hundreds of MB/s of
 * needless disk writes, and the synchronous serialization also stalls the
 * daemon's HTTP endpoints.
 */
const WRITE_COALESCE_MS = 1_000;

/**
 * Generates Rojo-compatible sourcemap.json for luau-lsp
 */
export class SourcemapGenerator {
  /** In-memory copy of the last sourcemap; avoids re-reading + re-parsing the file per change */
  private cachedRoot: SourcemapRoot | null = null;
  private cachedPath: string | null = null;
  /** mtime of our last disk write, to detect external writers (e.g. `azul pack`) */
  private lastWrittenMtimeMs: number | null = null;
  private writeTimer: NodeJS.Timeout | null = null;
  private pendingWritePath: string | null = null;
  private lastWriteAt = 0;

  constructor() {}

  private sortTreeNodes(nodes: Iterable<TreeNode>): TreeNode[] {
    return Array.from(nodes).sort((a, b) => {
      const nameCompare = a.name.localeCompare(b.name);
      if (nameCompare !== 0) return nameCompare;

      const classCompare = a.className.localeCompare(b.className);
      if (classCompare !== 0) return classCompare;

      return a.guid.localeCompare(b.guid);
    });
  }


  private findRootNode(nodes: Map<string, TreeNode>): TreeNode | null {
    const root = nodes.get("root");
    if (root) {
      return root;
    }

    for (const node of nodes.values()) {
      if (node.path.length === 0 && node.className === "DataModel") {
        return node;
      }
    }

    return null;
  }

  /**
   * Incrementally upsert a subtree into the sourcemap, optionally removing the old path first.
   * Falls back to full regeneration if anything goes wrong.
   */
  public upsertSubtree(
    node: TreeNode,
    allNodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
    outputPath: string,
    oldPath?: string[],
    isNew?: boolean,
  ): void {
    try {
      const sourcemap = this.readOrCreateRoot(outputPath);

      // If the node moved/renamed, prune the previous location
      if (oldPath && !this.pathsMatch(oldPath, node.path)) {
        this.removePath(sourcemap, oldPath, node.className, node.guid);
      }

      const newSubtree = this.buildNodeFromTree(node, fileMappings);
      if (newSubtree) {
        // One O(n) index build instead of an O(n) scan per ancestor segment
        const pathIndex = new Map<string, TreeNode>();
        for (const candidate of allNodes.values()) {
          pathIndex.set(JSON.stringify(candidate.path), candidate);
        }
        this.insertNodeAtPath(
          sourcemap,
          newSubtree,
          node.path,
          pathIndex,
          Boolean(isNew),
        );
        this.write(sourcemap, outputPath);
      }
    } catch (error) {
      log.warn("Incremental sourcemap update failed, regenerating:", error);
      this.generateAndWrite(allNodes, fileMappings, outputPath);
    }
  }

  /**
   * Generate complete sourcemap from tree and file mappings
   */
  public generate(
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
  ): SourcemapRoot {
    log.info("Generating sourcemap...");
    log.debug(
      `Total nodes: ${nodes.size}, File mappings: ${fileMappings.size}`,
    );

    const rootNode = this.findRootNode(nodes);
    const serviceNodes = rootNode
      ? this.sortTreeNodes(rootNode.children.values())
      : this.sortTreeNodes(
          Array.from(nodes.values()).filter((node) => node.path.length === 1),
        );

    const visited = new Set<string>();
    const children: SourcemapNode[] = [];

    for (const serviceNode of serviceNodes) {
      const built = this.buildNodeFromTree(
        serviceNode,
        fileMappings,
        visited,
        process.cwd(),
      );
      if (built) {
        children.push(built);
      }
    }

    const sourcemap: SourcemapRoot = {
      name: "Game",
      className: "DataModel",
      children,
    };

    log.success(`Sourcemap generated with ${children.length} root services`);
    return sourcemap;
  }

  /**
   * Write sourcemap to file (coalesced).
   *
   * The in-memory tree is updated immediately; disk writes are rate-limited to
   * one per WRITE_COALESCE_MS. A quiet-period write flushes right away, so a
   * single change is on disk instantly; only storms are coalesced.
   */
  public write(
    sourcemap: SourcemapRoot,
    outputPath: string = "sourcemap.json",
  ): void {
    this.cachedRoot = sourcemap;
    this.cachedPath = path.resolve(outputPath);
    this.pendingWritePath = outputPath;

    if (this.writeTimer) {
      // A flush is already scheduled; it will pick up the latest tree.
      return;
    }

    const sinceLast = Date.now() - this.lastWriteAt;
    if (sinceLast >= WRITE_COALESCE_MS) {
      this.writeNow();
      return;
    }

    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.writeNow();
    }, WRITE_COALESCE_MS - sinceLast);
    // A pending sourcemap flush must never keep the process alive on its own
    this.writeTimer.unref?.();
  }

  /** Flush any coalesced sourcemap write to disk now (call on daemon shutdown) */
  public flush(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
      this.writeNow();
    }
  }

  private writeNow(): void {
    const outputPath = this.pendingWritePath;
    if (!outputPath || !this.cachedRoot) return;
    this.pendingWritePath = null;

    try {
      // Ensure destination directory exists
      const dir = path.dirname(outputPath);
      if (dir && dir !== "." && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Compact by default: pretty-printing inflates a large sourcemap by
      // 30-50% on every write and costs extra serialization time. Rojo emits
      // compact sourcemaps too; set prettySourcemap for human-readable output.
      const json = config.prettySourcemap
        ? JSON.stringify(this.cachedRoot, null, 2)
        : JSON.stringify(this.cachedRoot);

      // Write-then-rename so readers (luau-lsp watches this file) never see a
      // half-written sourcemap. Rename can fail on Windows if a reader holds
      // the target open; fall back to an in-place write.
      const tmpPath = `${outputPath}.azul-tmp`;
      fs.writeFileSync(tmpPath, json, "utf-8");
      try {
        fs.renameSync(tmpPath, outputPath);
      } catch {
        fs.writeFileSync(outputPath, json, "utf-8");
        fs.rmSync(tmpPath, { force: true });
      }
      this.lastWriteAt = Date.now();
      try {
        this.lastWrittenMtimeMs = fs.statSync(outputPath).mtimeMs;
      } catch {
        this.lastWrittenMtimeMs = null;
      }
      log.debug(`Sourcemap written to: ${outputPath}`);
    } catch (error) {
      log.error("Failed to write sourcemap:", error);
    }
  }

  /**
   * Check if two paths match
   */
  private pathsMatch(path1: string[], path2: string[]): boolean {
    if (path1.length !== path2.length) return false;
    return path1.every((segment, i) => segment === path2[i]);
  }

  /**
   * Build a SourcemapNode from a TreeNode, recursively including children.
   */
  private buildNodeFromTree(
    node: TreeNode,
    fileMappings: Map<string, FileMapping>,
    visited: Set<string> = new Set(),
    cwd = process.cwd(),
  ): SourcemapNode | null {
    if (visited.has(node.guid)) {
      log.debug(
        `Detected cyclic path in sourcemap generation: ${node.path.join("/")}`,
      );
      return null;
    }
    visited.add(node.guid);

    const result: SourcemapNode = {
      name: node.name,
      className: node.className,
      guid: node.guid,
    };

    const mapping = fileMappings.get(node.guid);
    if (mapping) {
      const relativePath = path.relative(cwd, mapping.filePath);
      result.filePaths = [relativePath.replace(/\\/g, "/")];
    }

    const sortedChildren = this.sortTreeNodes(node.children.values());
    const children: SourcemapNode[] = [];
    for (const child of sortedChildren) {
      const built = this.buildNodeFromTree(child, fileMappings, visited, cwd);
      if (built) {
        children.push(built);
      }
    }

    if (children.length > 0) {
      result.children = children;
    }

    return result;
  }

  /**
   * Read an existing sourcemap or create a new root.
   *
   * Served from the in-memory cache when it is authoritative: either a
   * coalesced write is still pending (cache is newer than disk), or the file's
   * mtime matches our last write (nobody else touched it). An external writer
   * — `azul pack` adds properties the daemon doesn't know about — bumps the
   * mtime and forces a re-read so its data is preserved.
   */
  private readOrCreateRoot(outputPath: string): SourcemapRoot {
    const resolved = path.resolve(outputPath);
    if (this.cachedRoot && this.cachedPath === resolved) {
      if (this.pendingWritePath !== null) {
        return this.cachedRoot;
      }
      try {
        if (fs.statSync(resolved).mtimeMs === this.lastWrittenMtimeMs) {
          return this.cachedRoot;
        }
      } catch {
        // File vanished: fall through and recreate
      }
    }

    if (fs.existsSync(outputPath)) {
      try {
        const raw = fs.readFileSync(outputPath, "utf-8");
        const parsed = JSON.parse(raw) as SourcemapRoot;
        this.cachedRoot = parsed;
        this.cachedPath = resolved;
        return parsed;
      } catch (error) {
        log.warn("Failed to read existing sourcemap, recreating:", error);
      }
    }

    return {
      name: "Game",
      className: "DataModel",
      children: [],
    };
  }

  /**
   * Insert or replace a subtree at the given path, creating intermediate parents as needed.
   */
  private insertNodeAtPath(
    root: SourcemapRoot,
    newNode: SourcemapNode,
    pathSegments: string[],
    pathIndex: Map<string, TreeNode>,
    isNewEntry: boolean,
  ): void {
    if (pathSegments.length === 0) return;

    let currentChildren = root.children;

    for (let i = 0; i < pathSegments.length; i++) {
      const segment = pathSegments[i];
      const ancestorNode = pathIndex.get(
        JSON.stringify(pathSegments.slice(0, i + 1)),
      );
      const ancestorGuid = ancestorNode?.guid;

      let existingIndex = ancestorGuid
        ? currentChildren.findIndex((n) => (n as any).guid === ancestorGuid)
        : currentChildren.findIndex((n) => n.name === segment);

      if (i === pathSegments.length - 1) {
        const guidIndex = (newNode as any).guid
          ? currentChildren.findIndex(
              (n) => (n as any).guid === (newNode as any).guid,
            )
          : -1;

        if (guidIndex !== -1) {
          currentChildren.splice(guidIndex, 1, newNode);
          return;
        }

        if (isNewEntry) {
          // Appending preserves siblings with identical names/classes from being merged
          currentChildren.push(newNode);
          return;
        }

        existingIndex = currentChildren.findIndex(
          (n) => n.name === segment && n.className === newNode.className,
        );

        if (existingIndex !== -1) {
          currentChildren.splice(existingIndex, 1, newNode);
        } else {
          currentChildren.push(newNode);
        }
        return;
      }

      if (existingIndex === -1) {
        const className = ancestorNode?.className ?? "Folder";
        const placeholder: SourcemapNode = {
          name: segment,
          className,
          guid: ancestorGuid,
          children: [],
        };
        currentChildren.push(placeholder);
        existingIndex = currentChildren.length - 1;
      }

      const holder = currentChildren[existingIndex];
      if (!holder.children) {
        holder.children = [];
      }

      currentChildren = holder.children;
    }
  }

  /**
   * Generate and write sourcemap in one call
   */
  public generateAndWrite(
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
    outputPath: string = "sourcemap.json",
  ): void {
    const sourcemap = this.generate(nodes, fileMappings);
    this.write(sourcemap, outputPath);
  }

  /**
   * Remove a node (and now-empty ancestors) from an existing sourcemap file by path.
   * Falls back to full regeneration if the file is missing or malformed.
   */
  public prunePath(
    pathSegments: string[],
    outputPath: string,
    nodes: Map<string, TreeNode>,
    fileMappings: Map<string, FileMapping>,
    targetClassName?: string,
    targetGuid?: string,
  ): boolean {
    try {
      const hasCache =
        this.cachedRoot && this.cachedPath === path.resolve(outputPath);
      if (!hasCache && !fs.existsSync(outputPath)) {
        this.generateAndWrite(nodes, fileMappings, outputPath);
        return true;
      }

      const json = this.readOrCreateRoot(outputPath);

      const removed = this.removePath(
        json,
        pathSegments,
        targetClassName,
        targetGuid,
      );
      if (removed) {
        this.write(json, outputPath);
      }
      return removed;
    } catch (error) {
      log.warn("Prune failed, regenerating sourcemap:", error);
      this.generateAndWrite(nodes, fileMappings, outputPath);
      return true;
    }
  }

  /**
   * Remove node matching path; prune empty parents.
   */
  private removePath(
    root: SourcemapRoot,
    pathSegments: string[],
    targetClassName?: string,
    targetGuid?: string,
  ): boolean {
    if (pathSegments.length === 0) return false;

    const pruneRecursive = (
      nodes: SourcemapNode[] | undefined,
      idx: number,
    ): boolean => {
      if (!nodes) return false;
      const name = pathSegments[idx];
      let nodeIndex = nodes.findIndex((n) => {
        if (n.name !== name) return false;
        if (idx === pathSegments.length - 1) {
          if (targetGuid && (n as any).guid) {
            return (n as any).guid === targetGuid;
          }
          if (targetClassName) {
            return n.className === targetClassName;
          }
        }
        return true;
      });

      // Fallback to name-only match so we still prune even if class drifted
      if (nodeIndex === -1 && idx === pathSegments.length - 1) {
        if (targetGuid) {
          nodeIndex = nodes.findIndex((n) => (n as any).guid === targetGuid);
        }
        if (nodeIndex === -1) {
          nodeIndex = nodes.findIndex((n) => n.name === name);
        }
      }

      if (nodeIndex === -1) return false;

      const node = nodes[nodeIndex];

      if (idx === pathSegments.length - 1) {
        // Remove the entire subtree
        nodes.splice(nodeIndex, 1);
        return true;
      }

      const removed = pruneRecursive(node.children, idx + 1);

      // Clean up empty child containers
      if (
        removed &&
        node.children &&
        node.children.length === 0 &&
        !node.filePaths
      ) {
        nodes.splice(nodeIndex, 1);
      }

      return removed;
    };

    return pruneRecursive(root.children, 0);
  }

  /**
   * Validate that all paths in sourcemap point to existing files
   */
  public validate(sourcemap: SourcemapRoot): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];

    const checkNode = (node: SourcemapNode) => {
      if (node.filePaths) {
        for (const filePath of node.filePaths) {
          const fullPath = path.resolve(process.cwd(), filePath);
          if (!fs.existsSync(fullPath)) {
            errors.push(`Missing file: ${filePath}`);
          }
        }
      }

      if (node.children) {
        for (const child of node.children) {
          checkNode(child);
        }
      }
    };

    for (const child of sourcemap.children) {
      checkNode(child);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}
