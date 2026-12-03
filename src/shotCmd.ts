import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { log } from "./util/log.js";
import { config } from "./config.js";
import { daemonRequest, resolveDaemonTarget } from "./util/daemonHttp.js";
import type { ExecResult } from "./ipc/messages.js";
import { captureStudioWindowLinux } from "./shotLinux.js";

export interface ShotCommandOptions {
  /** Where to write the PNG (default: .azul/shots/shot-<timestamp>.png) */
  output?: string;
  /** Comma-separated Studio dot-paths of Models/BaseParts to auto-frame and capture in sequence */
  target?: string;
  /** Camera angle preset for --target: iso (default), front, back, left, right, top */
  angle?: string;
  /** Substring to pick between multiple Studio windows */
  window?: string;
  json?: boolean;
  explicitPort?: number;
}

/** Camera offset directions per angle preset (unit-ish vectors, Y = up) */
const ANGLE_OFFSETS: Record<string, [number, number, number]> = {
  iso: [1, 0.65, 1],
  front: [0, 0.15, 1],
  back: [0, 0.15, -1],
  left: [-1, 0.15, 0],
  right: [1, 0.15, 0],
  top: [0.001, 1, 0.001],
};

/**
 * `azul shot`: capture a screenshot of the Roblox Studio window to a PNG.
 *
 * Captured at the OS level (not through Roblox APIs), so it shows exactly
 * what the engine renders — lighting, post effects, UI — and works in edit
 * mode AND during playtests. Roblox's in-engine routes can't do this:
 * CaptureService's temp ids can't be read back into an EditableImage, and
 * software re-renderers (the PhotoBooth-plugin approach) only approximate
 * the scene in edit mode.
 *
 * `--target <StudioPath>` frames a Model/BasePart first (PhotoBooth-style
 * bounding-box fit via the exec channel), captures, then restores the camera.
 *
 * Exit codes: 0 = PNG written (path printed), 2 = Studio not running /
 * capture failed / unsupported platform.
 */
export class ShotCommand {
  constructor(private readonly options: ShotCommandOptions = {}) {}

  public async run(): Promise<number> {
    if (process.platform !== "win32" && process.platform !== "linux") {
      log.error(
        "azul shot supports Windows (Win32 API) and Linux (Wayland + grim) only.",
      );
      return 2;
    }

    const angle = (this.options.angle ?? "iso").toLowerCase();
    if (!ANGLE_OFFSETS[angle]) {
      log.error(
        `Unknown --angle "${this.options.angle}". Use one of: ${Object.keys(ANGLE_OFFSETS).join(", ")}.`,
      );
      return 2;
    }

    const targets = (this.options.target ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const defaultDir = path.join(config.projectRoot, ".azul", "shots");

    // Plain capture: whatever the Studio window currently shows
    if (targets.length === 0) {
      const outputPath = path.resolve(
        this.options.output ?? path.join(defaultDir, `shot-${stamp}.png`),
      );
      return this.captureTo(outputPath, null);
    }

    // Target mode: frame each target (PhotoBooth-style bounding-box fit),
    // capture, and restore the camera once at the end.
    let restoreCamera: (() => Promise<void>) | null = null;
    const captured: string[] = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        const framed = await this.frameTarget(target, angle);
        if (!framed.ok) {
          log.error(`${target}: ${framed.error}`);
          return 2;
        }
        // Remember only the FIRST original camera, so the final restore
        // returns to where the user actually was.
        if (!restoreCamera) restoreCamera = framed.restore;

        // Give Studio a moment to render the new camera position
        // Linux: a hidden XWayland window presents on a fallback timer of
        // up to a second, so wait past it or the shot shows the old camera.
        await new Promise((resolve) =>
          setTimeout(resolve, process.platform === "linux" ? 1200 : 400),
        );

        const safeName = target.replace(/[^A-Za-z0-9_.-]/g, "_");
        const outputPath = path.resolve(
          targets.length === 1 && this.options.output
            ? this.options.output
            : path.join(defaultDir, `shot-${stamp}-${safeName}-${angle}.png`),
        );
        const code = await this.captureTo(outputPath, target);
        if (code !== 0) return code;
        captured.push(outputPath);
      }
      return 0;
    } finally {
      if (restoreCamera) {
        await restoreCamera();
      }
    }
  }

  private async captureTo(
    outputPath: string,
    targetLabel: string | null,
  ): Promise<number> {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const result =
      process.platform === "linux"
        ? await captureStudioWindowLinux(
            outputPath,
            this.options.window,
            resolveDaemonTarget(this.options.explicitPort).port,
          )
        : await this.captureWindow(outputPath, this.options.window);
    if (!result.ok) {
      log.error(result.error);
      return 2;
    }

    if (this.options.json) {
      console.log(
        JSON.stringify(
          { ok: true, path: outputPath, size: result.size, target: targetLabel },
          null,
          2,
        ),
      );
    } else {
      log.success(
        `Captured ${result.size}${targetLabel ? ` of ${targetLabel}` : ""} -> ${outputPath}`,
      );
    }
    return 0;
  }

  /**
   * Capture the Studio window with PrintWindow(PW_RENDERFULLCONTENT), which
   * renders GPU-composited windows even when they are behind other windows.
   * A minimized window is restored first (it has no pixels to print).
   */
  private captureWindow(
    outputPath: string,
    windowFilter?: string,
  ): Promise<{ ok: true; size: string } | { ok: false; error: string }> {
    const escapedPath = outputPath.replace(/'/g, "''");
    const escapedFilter = (windowFilter ?? "").replace(/'/g, "''");

    const script = `
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
public static class AzulShot {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string Capture(IntPtr hwnd, string path) {
    if (IsIconic(hwnd)) { ShowWindow(hwnd, 9); System.Threading.Thread.Sleep(500); }
    RECT r; GetWindowRect(hwnd, out r);
    int w = r.Right - r.Left, h = r.Bottom - r.Top;
    if (w <= 0 || h <= 0) return "ERR:window has no visible size";
    using (Bitmap bmp = new Bitmap(w, h)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        IntPtr hdc = g.GetHdc();
        bool ok = PrintWindow(hwnd, hdc, 2);
        g.ReleaseHdc(hdc);
        if (!ok) return "ERR:PrintWindow failed";
      }
      bmp.Save(path, ImageFormat.Png);
      return "OK:" + w + "x" + h;
    }
  }
}
'@
$filter = '${escapedFilter}'
$candidates = Get-Process | Where-Object { $_.ProcessName -like 'RobloxStudio*' -and $_.MainWindowHandle -ne 0 }
if ($filter -ne '') { $candidates = $candidates | Where-Object { $_.MainWindowTitle -like ('*' + $filter + '*') } }
$proc = $candidates | Select-Object -First 1
if (-not $proc) { Write-Output 'ERR:No Roblox Studio window found (is Studio running?)'; exit 0 }
Write-Output ('TITLE:' + $proc.MainWindowTitle)
Write-Output ([AzulShot]::Capture($proc.MainWindowHandle, '${escapedPath}'))
`;

    return new Promise((resolve) => {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          encoded,
        ],
        { windowsHide: true },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

      const timer = setTimeout(() => {
        child.kill();
        resolve({ ok: false, error: "Screenshot capture timed out after 20s" });
      }, 20_000);

      child.on("close", () => {
        clearTimeout(timer);
        const okLine = stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith("OK:"));
        if (okLine) {
          resolve({ ok: true, size: okLine.slice(3) });
          return;
        }
        const errLine = stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith("ERR:"));
        resolve({
          ok: false,
          error:
            errLine?.slice(4) ??
            `Capture failed${stderr ? `: ${stderr.trim().split(/\r?\n/)[0]}` : ""}`,
        });
      });

      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ ok: false, error: `Could not run PowerShell: ${error}` });
      });
    });
  }

  /**
   * Move the edit-session camera to frame a Model/BasePart (bounding-box fit
   * with a 3/4 view), returning a restore callback for the original CFrame.
   */
  private async frameTarget(
    targetPath: string,
    angle: string,
  ): Promise<
    | { ok: true; restore: () => Promise<void> }
    | { ok: false; error: string }
  > {
    const daemon = resolveDaemonTarget(this.options.explicitPort);
    const offset = ANGLE_OFFSETS[angle] ?? ANGLE_OFFSETS.iso;

    const frameSource = `
local args = ...
local current = game
for segment in string.gmatch(args.path, "[^%.]+") do
	local found
	pcall(function() found = current:FindFirstChild(segment) or game:GetService(segment) end)
	if not found then error(("'%s' not found while resolving '%s'"):format(segment, args.path)) end
	current = found
end

local cframe, size
if current:IsA("Model") then
	cframe, size = current:GetBoundingBox()
elseif current:IsA("BasePart") then
	cframe, size = current.CFrame, current.Size
else
	error(args.path .. " is a " .. current.ClassName .. "; expected a Model or BasePart")
end

local camera = workspace.CurrentCamera
local old = camera.CFrame
local radius = math.max(size.Magnitude / 2, 0.5)
local distance = radius / math.tan(math.rad(camera.FieldOfView) / 2) * 1.2
local offset = Vector3.new(args.offset[1], args.offset[2], args.offset[3]).Unit * distance
camera.CFrame = CFrame.lookAt(cframe.Position + offset, cframe.Position)

return { old:GetComponents() }
`;

    const response = await daemonRequest(
      daemon.port,
      "POST",
      "/exec",
      {
        source: frameSource,
        chunkName: "azul-shot-frame",
        args: { path: targetPath, offset },
        timeoutMs: 10_000,
        waypoint: "azul shot",
      },
      15_000,
    );

    if (!response || response.status !== 200) {
      const body = response?.body as { error?: string } | null;
      return {
        ok: false,
        error:
          body?.error ??
          "--target needs a running daemon with Studio connected (to position the camera).",
      };
    }

    const result = response.body as ExecResult;
    if (!result.success) {
      return { ok: false, error: `Could not frame target: ${result.error}` };
    }

    const components = result.results?.[0];
    const restore = async (): Promise<void> => {
      if (!Array.isArray(components) || components.length !== 12) return;
      await daemonRequest(
        daemon.port,
        "POST",
        "/exec",
        {
          source:
            "local args = ...\nworkspace.CurrentCamera.CFrame = CFrame.new(table.unpack(args.components))\nreturn true",
          chunkName: "azul-shot-restore",
          args: { components },
          timeoutMs: 10_000,
          waypoint: "azul shot",
        },
        15_000,
      );
    };

    return { ok: true, restore };
  }
}
