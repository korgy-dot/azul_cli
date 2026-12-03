import test from "node:test";
import assert from "node:assert/strict";

import {
  pickStudioWindows,
  type StudioProc,
  type Toplevel,
} from "../shotLinux.js";

const win = (identifier: string, title: string, appId = ""): Toplevel => ({
  identifier,
  title,
  appId,
});
const ids = (windows: Toplevel[]) => windows.map((w) => w.identifier);

/** Two Vinegar Studios, each in its own Wine virtual desktop */
const procs: StudioProc[] = [
  { pid: 10, cmdline: "explorer.exe /desktop=aaa,1x1 RobloxStudioBeta.exe", start: 100 },
  { pid: 11, cmdline: "/vinegar/RobloxStudioBeta.exe", start: 101 },
  { pid: 20, cmdline: "explorer.exe /desktop=bbb,1x1 RobloxStudioBeta.exe", start: 200 },
  { pid: 21, cmdline: "/vinegar/RobloxStudioBeta.exe", start: 201 },
];
const first = win("a", "aaa - Wine Desktop", "explorer.exe");
const second = win("b", "bbb - Wine Desktop", "explorer.exe");

test("pickStudioWindows takes Studio and nothing that merely resembles it", () => {
  const plain = win("s", "Pandora - Roblox Studio", "robloxstudiobeta.exe");
  const bystanders = [
    win("1", "shotCmd.ts - Visual Studio Code", "code"),
    win("2", "Roblox Studio | Documentation - Brave", "brave"),
    win("3", "Roblox", "robloxplayerbeta.exe"),
    // the Roblox player (or any game) in its own Wine virtual desktop
    win("4", "ccc - Wine Desktop", "explorer.exe"),
  ];
  assert.deepEqual(
    ids(pickStudioWindows([...bystanders, plain, first], procs)),
    ["s", "a"],
  );
  assert.deepEqual(
    pickStudioWindows([first], []),
    [],
    "a Wine desktop without a Studio process behind it is not Studio",
  );
});

test("pickStudioWindows puts the daemon's Studio first", () => {
  assert.deepEqual(
    ids(pickStudioWindows([first, second], procs, undefined, { pids: [21] })),
    ["b", "a"],
  );
  assert.deepEqual(
    ids(pickStudioWindows([second, first], procs, undefined, { pids: [11] })),
    ["a", "b"],
  );
  // X11 reports owning processes: exact, whatever the titles say
  const rosemary = (id: string, pid: number): Toplevel => ({
    ...win(id, "Roblox Studio", "rosemary com.Roblox.RobloxStudio"),
    pids: [pid],
  });
  assert.deepEqual(
    ids(
      pickStudioWindows([rosemary("x", 30), rosemary("y", 31)], [], undefined, {
        pids: [31],
      }),
    ),
    ["y", "x"],
  );
  const one = win("1", "One - Roblox Studio");
  const two = win("2", "Two - Roblox Studio");
  assert.deepEqual(
    ids(pickStudioWindows([one, two], [], undefined, { pids: [], place: "Two" })),
    ["2", "1"],
  );
});

test("pickStudioWindows --window matches any title or app id, case-insensitively", () => {
  const editor = win("1", "notes - Kate", "org.kde.kate");
  assert.deepEqual(ids(pickStudioWindows([editor, first], procs, "KATE")), ["1"]);
  assert.deepEqual(pickStudioWindows([editor, first], procs, "nope"), []);
});
