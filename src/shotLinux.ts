import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { daemonRequest } from "./util/daemonHttp.js";
import { connectX11 } from "./shotX11.js";

const run = promisify(execFile);

/** A window, from the compositor (ext-foreign-toplevel-list) or from X11. */
export interface Toplevel {
  /** What `grim -T` captures by, or the X11 window id */
  identifier: string;
  title: string;
  appId: string;
  /** Processes with a window inside this one; only X11 knows */
  pids?: number[];
}

/** A Studio-related process from /proc. */
export interface StudioProc {
  pid: number;
  cmdline: string;
  /** Start time in clock ticks since boot (/proc/<pid>/stat field 22) */
  start: number;
}

/** Which Studio this project's daemon talks to, to choose between several. */
export interface StudioHint {
  /** Pids holding a connection to the daemon (the Studio plugin) */
  pids: number[];
  /** `game.Name` of the connected place; Studio titles its window with it */
  place?: string;
}

/**
 * List the compositor's windows by speaking ext-foreign-toplevel-list over
 * the Wayland socket directly: no compositor-specific tool, and it yields
 * exactly the identifiers grim's toplevel capture takes.
 */
export function listToplevels(): Promise<Toplevel[]> {
  return new Promise((resolve, reject) => {
    const LIST = "ext_foreign_toplevel_list_v1";
    const socket = net.connect(
      path.resolve(
        process.env.XDG_RUNTIME_DIR ?? "",
        process.env.WAYLAND_DISPLAY ?? "wayland-0",
      ),
    );
    const fail = (reason: string) => {
      socket.destroy();
      reject(new Error(reason));
    };
    socket.setTimeout(5000, () => fail("the Wayland compositor timed out"));
    socket.on("error", (error) =>
      fail(`no Wayland session to capture from (${error.message})`),
    );

    const send = (id: number, opcode: number, ...args: (number | string)[]) => {
      const body = Buffer.concat(
        args.map((arg) => {
          if (typeof arg === "number") {
            const word = Buffer.alloc(4);
            word.writeUInt32LE(arg);
            return word;
          }
          // string: length including the NUL, then bytes padded to 4
          const length = Buffer.byteLength(arg) + 1;
          const text = Buffer.alloc(4 + Math.ceil(length / 4) * 4);
          text.writeUInt32LE(length);
          text.write(arg, 4);
          return text;
        }),
      );
      const header = Buffer.alloc(8);
      header.writeUInt32LE(id);
      header.writeUInt32LE((((8 + body.length) << 16) | opcode) >>> 0, 4);
      socket.write(Buffer.concat([header, body]));
    };
    const text = (body: Buffer, at = 0) =>
      body.toString("utf8", at + 4, at + 4 + body.readUInt32LE(at) - 1);

    // Object ids: 1 display, 2 registry, 3 "globals listed", 4 the toplevel
    // list, 5 "toplevels listed"; the server allocates one per window.
    const windows = new Map<number, Toplevel>();
    let listGlobal: number | null = null;
    let pending = Buffer.alloc(0);
    send(1, 1, 2); // wl_display.get_registry
    send(1, 0, 3); // wl_display.sync

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const size = pending.readUInt32LE(4) >>> 16;
        if (size < 8 || pending.length < size) break;
        const id = pending.readUInt32LE(0);
        const opcode = pending.readUInt32LE(4) & 0xffff;
        const body = pending.subarray(8, size);
        pending = pending.subarray(size);

        if (id === 1 && opcode === 0) return fail(text(body, 8));
        if (id === 2 && opcode === 0 && text(body, 4) === LIST) {
          listGlobal = body.readUInt32LE(0);
        } else if (id === 3) {
          if (listGlobal === null) {
            return fail(
              "this compositor has no ext-foreign-toplevel-list, which window capture needs (Hyprland, Sway 1.11+ and other recent wlroots compositors have it)",
            );
          }
          send(2, 0, listGlobal, LIST, 1, 4); // wl_registry.bind
          send(1, 0, 5);
        } else if (id === 4 && opcode === 0) {
          windows.set(body.readUInt32LE(0), {
            identifier: "",
            title: "",
            appId: "",
          });
        } else if (id === 5) {
          socket.destroy();
          return resolve([...windows.values()]);
        } else {
          const window = windows.get(id);
          if (window && opcode === 2) window.title = text(body);
          if (window && opcode === 3) window.appId = text(body);
          if (window && opcode === 4) window.identifier = text(body);
        }
      }
    });
  });
}

/**
 * Processes whose command line mentions Roblox Studio: Studio itself (Wine's
 * RobloxStudioBeta.exe, or the macOS binary on Rosemary) and the
 * `explorer.exe /desktop=<name> ... RobloxStudioBeta.exe` that hosts it when
 * Vinegar runs it in a Wine virtual desktop.
 */
export function listStudioProcs(): StudioProc[] {
  const found: StudioProc[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // argv is NUL-separated
      const cmdline = fs
        .readFileSync(`/proc/${entry}/cmdline`, "latin1")
        .replace(/\0+/g, " ");
      if (!/robloxstudio/i.test(cmdline)) continue;
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "latin1");
      // comm may contain spaces and parens; fields resume after the last ")"
      const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      found.push({ pid: Number(entry), cmdline, start });
    } catch {
      // process vanished or is not readable; skip it
    }
  }
  return found;
}

const desktopOf = (proc: StudioProc) =>
  /\/desktop=([^, ]+)/.exec(proc.cmdline)?.[1];

/**
 * The Studio windows among `toplevels`, the hinted one first. Studio shows up
 * either as "<place> - Roblox Studio" or, in a Wine virtual desktop, as
 * "<name> - Wine Desktop" where <name> is the desktop a Studio explorer.exe
 * was started with. Anything else (the Roblox player, another Wine desktop,
 * a browser tab about Studio) is not Studio. With `filter`, every window
 * whose title or app id contains it qualifies instead.
 */
export function pickStudioWindows(
  toplevels: Toplevel[],
  procs: StudioProc[],
  filter?: string,
  hint: StudioHint = { pids: [] },
): Toplevel[] {
  const desktops = procs.filter(desktopOf);
  const wineDesktop = (window: Toplevel) =>
    /^(.*) - Wine Desktop$/.exec(window.title)?.[1];
  const needle = filter?.trim().toLowerCase();

  // shortcut: without X11's window pids, nothing says which virtual desktop
  // a Wine process lives in, so a Studio is paired with the last desktop
  // started before it. Wrong if another Studio desktop opened before this
  // Studio respawned itself; only reached when X11 is unreachable.
  const ourDesktops = hint.pids.map((pid) => {
    const studio = procs.find(
      (proc) => proc.pid === pid && /\.exe/i.test(proc.cmdline),
    );
    const host = desktops
      .filter((proc) => studio && proc.start <= studio.start)
      .sort((a, b) => b.start - a.start)[0];
    return host && desktopOf(host);
  });
  const ours = (window: Toplevel) =>
    window.pids
      ? window.pids.some((pid) => hint.pids.includes(pid))
      : ourDesktops.includes(wineDesktop(window) ?? "") ||
        (!!hint.place && window.title.startsWith(`${hint.place} - `));

  return toplevels
    .filter((window) => {
      if (needle) {
        return `${window.title}\n${window.appId}`.toLowerCase().includes(needle);
      }
      const desktop = wineDesktop(window);
      return desktop !== undefined
        ? desktops.some((proc) => desktopOf(proc) === desktop)
        : /roblox\s*studio$/i.test(window.title) ||
            /robloxstudio/i.test(window.appId);
    })
    .sort((a, b) => Number(ours(b)) - Number(ours(a)));
}

/**
 * Give Wayland toplevels the owning pids X11 knows. Only where a title names
 * exactly one window on each side: nothing else ties the two lists together.
 */
export function attachX11Pids(
  toplevels: Toplevel[],
  x11Windows: Toplevel[],
): Toplevel[] {
  const only = (list: Toplevel[], title: string) => {
    const same = list.filter((window) => window.title === title);
    return same.length === 1 ? same[0] : undefined;
  };
  return toplevels.map((window) => {
    const twin = only(toplevels, window.title) && only(x11Windows, window.title);
    return twin ? { ...window, pids: twin.pids } : window;
  });
}

/** Ask the OS and the daemon which Studio this project is connected to. */
async function daemonStudioHint(port: number): Promise<StudioHint> {
  const hint: StudioHint = { pids: [] };
  try {
    const { stdout } = await run(
      "ss",
      ["-Htnp", "state", "established", "dport", "=", `:${port}`],
      { timeout: 5000 },
    );
    hint.pids = [...stdout.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
  } catch {
    // no ss: the place name below still helps outside virtual desktops
  }
  const reply = await daemonRequest(
    port,
    "POST",
    "/exec",
    { source: "return game.Name", chunkName: "azul-shot-place" },
    5000,
  );
  const name = (reply?.body as { results?: unknown[] } | null)?.results?.[0];
  if (typeof name === "string") hint.place = name;
  return hint;
}

/**
 * Linux backend. Studio may run on Wine/Proton (Vinegar) or Rosemary (Quadra).
 *   - `grim -T` (grim 1.5+) where the compositor supports toplevel capture
 *     (Hyprland, Sway 1.11+): renders the window's own surfaces, so like
 *     PrintWindow on Windows it works while Studio is behind other windows
 *     or on another workspace.
 *   - Otherwise (KDE, GNOME, X11 sessions) the window is read through X11,
 *     which Studio's window lives on even under Wayland (XWayland).
 */
export async function captureStudioWindowLinux(
  outputPath: string,
  windowFilter: string | undefined,
  daemonPort: number,
): Promise<{ ok: true; size: string } | { ok: false; error: string }> {
  let x11: Awaited<ReturnType<typeof connectX11>> | undefined;
  const listX11 = async (): Promise<Toplevel[]> => {
    x11 = await connectX11();
    return (await x11.windows()).map((window) => ({
      ...window,
      identifier: String(window.id),
    }));
  };
  // Capture through X11 instead of grim
  let viaX11 = false;
  try {
    let toplevels = await listToplevels().catch(async (noWayland) => {
      viaX11 = true;
      return listX11().catch((noX11) => {
        throw new Error(`${noWayland.message}; ${noX11.message}`);
      });
    });
    const procs = listStudioProcs();
    let windows = pickStudioWindows(toplevels, procs, windowFilter);
    if (windows.length > 1) {
      // Several Studios: only X11 knows which process owns which window.
      // A Studio need not be there though (Rosemary, and Proton with
      // PROTON_ENABLE_WAYLAND, are Wayland-native), so switch to X11 only
      // when it sees every Studio; otherwise borrow the pids it does know.
      if (!viaX11) {
        const x11Windows = await listX11().catch(() => []);
        if (
          pickStudioWindows(x11Windows, procs, windowFilter).length ===
          windows.length
        ) {
          viaX11 = true;
          toplevels = x11Windows;
        } else {
          toplevels = attachX11Pids(toplevels, x11Windows);
        }
      }
      windows = pickStudioWindows(
        toplevels,
        procs,
        windowFilter,
        await daemonStudioHint(daemonPort),
      );
    }
    if (windows.length === 0) {
      return {
        ok: false,
        error: windowFilter
          ? `No window whose title matches "${windowFilter}" is open.`
          : "No Roblox Studio window found (is Studio running? --window <title substring> picks one by hand)",
      };
    }
    if (viaX11 && x11) {
      await x11.capture(Number(windows[0].identifier), outputPath);
    } else {
      await run("grim", ["-T", windows[0].identifier, outputPath], {
        timeout: 15_000,
      });
    }
    const head = fs.readFileSync(outputPath).subarray(16, 24);
    return {
      ok: true,
      size: `${head.readUInt32BE(0)}x${head.readUInt32BE(4)}`,
    };
  } catch (error) {
    fs.rmSync(outputPath, { force: true });
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    return {
      ok: false,
      error:
        failure.code === "ENOENT" && failure.path === "grim"
          ? "grim is not installed; azul shot on Linux captures through it (needs grim 1.5+)."
          : `Capture failed: ${failure.stderr?.trim().split("\n")[0] || failure.message}`,
    };
  } finally {
    x11?.close();
  }
}
