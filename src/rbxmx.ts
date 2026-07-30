import type { InstanceData } from "./ipc/messages.js";
import { isScriptClassName } from "./util/scriptFile.js";

/**
 * Serializes instance data into a Roblox XML model (`.rbxmx`).
 *
 * This is the subset needed to ship a plugin: hierarchy, names, classes, and
 * script Source. Properties and attributes are not emitted — the plugin tree is
 * only Folders and scripts.
 */

const XML_HEADER =
  '<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
  'xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">';

interface XmlNode {
  data: InstanceData;
  children: XmlNode[];
}

/** Escape text for an XML element body or attribute */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * XML 1.0 forbids most control characters outright — there is no escape for
 * them. Drop them rather than emit a file Studio refuses to open.
 */
function stripInvalidXmlChars(value: string): string {
  return value.replace(/[^\u0009\u000a\u000d\u0020-\uffff]/g, "");
}

/**
 * Wrap source in CDATA. A literal `]]>` inside the source would close the
 * section early, so split it across two CDATA blocks.
 */
function toCdata(source: string): string {
  const safe = stripInvalidXmlChars(source).split("]]>").join("]]]]><![CDATA[>");
  return `<![CDATA[${safe}]]>`;
}

/** Build a parent/child tree from flat instance data keyed by its path */
function buildTree(instances: InstanceData[]): XmlNode[] {
  const byPath = new Map<string, XmlNode>();

  // Shallowest first so a parent always exists before its children are attached
  const sorted = [...instances].sort((a, b) => {
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.join("/").localeCompare(b.path.join("/"));
  });

  for (const data of sorted) {
    byPath.set(data.path.join("/"), { data, children: [] });
  }

  const roots: XmlNode[] = [];
  for (const data of sorted) {
    const node = byPath.get(data.path.join("/"))!;
    const parentKey = data.path.slice(0, -1).join("/");
    const parent = data.path.length > 1 ? byPath.get(parentKey) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Deterministic output: same input tree always produces the same bytes
  const sortChildren = (node: XmlNode): void => {
    node.children.sort(
      (a, b) =>
        a.data.name.localeCompare(b.data.name) ||
        a.data.className.localeCompare(b.data.className),
    );
    node.children.forEach(sortChildren);
  };
  roots.forEach(sortChildren);
  roots.sort((a, b) => a.data.name.localeCompare(b.data.name));

  return roots;
}

export function buildRbxmx(instances: InstanceData[]): string {
  const roots = buildTree(instances);
  const lines: string[] = [XML_HEADER];
  let referent = 0;

  const emit = (node: XmlNode, depth: number): void => {
    const pad = "  ".repeat(depth);
    const { className, name, source } = node.data;

    lines.push(`${pad}<Item class="${escapeXml(className)}" referent="RBX${referent++}">`);
    lines.push(`${pad}  <Properties>`);
    lines.push(`${pad}    <string name="Name">${escapeXml(name)}</string>`);

    if (isScriptClassName(className)) {
      lines.push(
        `${pad}    <ProtectedString name="Source">${toCdata(source ?? "")}</ProtectedString>`,
      );
    }

    lines.push(`${pad}  </Properties>`);

    for (const child of node.children) {
      emit(child, depth + 1);
    }

    lines.push(`${pad}</Item>`);
  };

  for (const root of roots) {
    emit(root, 1);
  }

  lines.push("</roblox>");
  return `${lines.join("\n")}\n`;
}
