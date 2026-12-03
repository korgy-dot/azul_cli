# <span><img src="./docs/assets/logo.png" alt="Azul Logo" height="30"></span> Azul

Azul is a two-way synchronization tool between Roblox Studio and your local filesystem with full Luau-LSP support, which allows code completion & type checking.

Azul allows you to use professional-grade tools like Visual Studio Code in Roblox development.

_Yes, the name is a pun on Rojo (Spanish for "red"). Azul means "blue"!_

<a href="#quick-start"><b>Quick Start</b></a> — <a href="#why-azul"><b>Why Azul</b></a> — <a href="https://azul.ransomwave.games"><b>Documentation</b></a> — <a href="https://azul.ransomwave.games/discord"><b>Discord</b></a>

## Philosophy

Azul treats **Studio as the source of truth**. The local filesystem mirrors what's in Studio, not the other way around.

It avoids the complexity and ambiguity that can come with tools like Rojo: for example, deciding a new Script's parent class, properties, or attributes. Rather than trying to encode Studio state in extra files (i.e. `model.json`, `meta.json`...), Azul lets Studio determine state. This leads to a much simpler and more intuitive workflow.

While Azul mainly follows this philosophy, it doesn't cut you off from the filesystem. Build from local files using the `azul build` command, or selectively push files using `azul push`.

## Features

- - [x] 🔄 **Bi-directional sync**: Changes in Studio update files, and file edits update Studio
- - [x] 🌳 **DataModel mirroring**: Instance hierarchy 1:1 mapped to folder structure
- - [x] 🎯 **No manual config / required structure**: Works out of the box with new and existing Roblox Studio projects, regardless of structure
- - [x] 🏗️ **[Build command](https://azul.ransomwave.games/getting-started/projects/#build-from-an-existing-local-project)**: Sync your local files into Studio with `azul build`.
- - [x] 📦 **[Push command](https://azul.ransomwave.games/commands/#azul-push)**: Selectively push local files into Studio using `azul push`. Useful when importing external libraries or using package managers (i.e Wally)
- - [x] 🏛️ **[Fully hermetic builds](https://azul.ransomwave.games/commands/#azul-pack)**: Fully serialize Instance properties using `azul pack`, allowing for clean, reproductible builds when `build`ing or `push`ing.
- - [x] ⚡ **[Exec command](#running-scripts-in-studio)**: Run Luau inside Studio from your terminal with `azul exec`. Scaffold instances, query the DataModel, or automate edits without leaving the CLI.
- - [x] 🔍 **[Observable sync](#verifying-sync)**: Every patch is acknowledged by Studio, `azul status` reports per-file sync health and uncommitted drafts, `azul diff` compares disk against Studio (distinct exit codes for "differs" vs "stale draft"), `azul commit` commits Studio drafts from the CLI, and `azul sync --wait` is a real barrier — no more guessing whether a change landed.
- - [x] 🛟 **Conflict-aware reconnects**: A restart snapshot never silently overwrites disk. Files edited while the daemon was down are kept, Studio's copy is quarantined to `.azul/conflicts/`, and the conflict is reported in `azul status` — nothing is ever silently destroyed.
- - [x] ✨ **[New command](#creating-instances-from-the-cli)**: `azul new ReplicatedStorage.Modules.Foo` creates the instance in Studio and hands you its file path when it lands on disk.
- - [x] 🔌 **One-command plugin install**: `azul plugin install` compiles the companion plugin from source into an `.rbxmx` and drops it in your Studio plugins folder. No Rojo, no Marketplace.
- - [x] 🤖 **[Agent docs](#agent-docs)**: Syncing generates an `AZUL.md` reference (imported by `CLAUDE.md`) so coding agents know the project layout and commands without being told.
- - [x] 🔴 **Rojo compatibility mode**: Supports importing from Rojo projects with the `--rojo` flag.
- - [x] 🗺️ **Automatic sourcemap generation**: Generates a Rojo-compatible `sourcemap.json` so tools like Luau-lsp work out of the box.

## Why Azul?

Because Azul is as simple as it gets: Run the `azul` command in your project folder, connect the companion plugin in Studio & start coding.

Compatible with projects both old and new, no more extra worrying about how to “Rojo-ify” your project. Your code is literally 1:1 mapped to what’s in Studio.

### Why not use Rojo?

Rojo is the industry standard for a reason, but it's built on a specific premise: the filesystem must be the source of truth. While this works for traditional software, it creates a massive "philosophy gap" when applied to a visual, instance-based engine like Roblox.

Whether you use Rojo fully or partially, you run into the same fundamental problems:

- **Fully Managed**: To keep everything on the filesystem, you have to define your entire game hierarchy in JSON or manage opaque `.rbxm` files. This turns a visual engine into a text-config chore.
- **Partially Managed**: Most settle for a hybrid approach to avoid the pitfalls of fully managed, but this also introduces new problems. Your local files are no longer a true reflection of your Studio project, since they are missing literal chunks of your project. This leads to confusion & a fractured workflow where you constantly switch contexts between Studio and your IDE.

Instead of fighting Studio, Azul embraces it as the source of truth and mirrors it to your filesystem in real-time. You get the best of both worlds: the power of external tooling & the seamless, visual workflow of Studio.

### Why not use Roblox Script Sync?

Azul offers several advantages over the upcoming Script Sync feature:

- **Azul mirrors everything**: Script Sync can only sync specified folders and scripts, not entire projects. Azul directly mirrors the entire DataModel, meaning you don't have to worry about manually syncing specific parts of your project.

- **Building from filesystem**: Script Sync is a "live-only" link with no manual override. Azul gives you the `azul build` command, allowing you to forcefully push your local state into Studio. This is essential for maintaining a clean state or recovering from accidental Studio changes.

- **First-class Package Support**: Syncing external libraries or using package managers (Wally, pesde) is seamless with `azul push`. You don't have to manually set up sync roots for every new package you install; Azul just handles it.

- **Rojo compatibility**: Azul can import existing Rojo projects using the `--rojo` & `--rojo-project <file>` flags, making Azul compatible with many existing open source projects.
  - **Generates a Rojo-compatible `sourcemap.json`**: This allows any tooling that require Rojo-style sourcemaps _(like luau-lsp, the language server)_ to work seamlessly.

- **Zero commitment**: Azul requires no commitment to a specific project structure. If you want to try out Script Sync (or any other tool) in the future, Azul won't get in your way.

---

## Quick Start

### Auto-Install (Recommended)

1. Install Node.js from [nodejs.org](https://nodejs.org/).
2. Run the following command in your terminal:
   ```ps1
   npm install azul-sync -g
   ```
3. Install the Azul Companion Plugin into Roblox Studio, then restart Studio:
   ```ps1
   azul plugin install
   ```
   - Other install options: **[Azul Plugin: Install Instructions](/plugin/README.md)**
4. Create a new Folder to house your Azul project and open it in your IDE.
5. With the terminal in your project folder, run:
   ```
   azul
   ```
6. In Roblox Studio, click on the "Connect" button in the Azul plugin.
7. Start coding!
8. _(Optional)_ For the best experience, check out the [Recommended Tools & Extensions](#recommended-tools--extensions).

### Manual Install

1. Clone this repository using Git:
   ```ps1
   git clone https://github.com/Ransomwave/azul.git
   ```
2. Install Node.js from [nodejs.org](https://nodejs.org/) or by using your system's package manager:
   ```ps1
   # Windows (using winget)
   winget install OpenJS.NodeJS.LTS
   # macOS (using Homebrew)
   brew install node
   # Linux (using apt)
   sudo apt install nodejs npm
   ```
3. Install dependencies by running
   ```ps1
   npm install
   ```
4. Build the project
   ```ps1
   npm run build
   ```
5. Install the project globally
   ```ps1
   npm install -g .
   ```
6. Install the Azul Companion Plugin to Roblox Studio.
   - **Guide: [Azul Plugin: Install Instructions](/plugin/README.md)**
7. Create a new Folder to house your Azul project and open it in your IDE.
8. With the terminal in your project folder, run:
   ```ps1
   azul
   ```
9. In Roblox Studio, click on the "Connect" button in the Azul plugin.

## Running scripts in Studio

`azul exec` runs Luau inside the connected Studio session and prints whatever it
logs and returns. This is the fast path for generating instances, inspecting the
live DataModel, or automating edits from a terminal or a coding agent — no
round-trip through a script file you have to remember to delete.

```ps1
# Inline
azul exec -e "return #workspace:GetDescendants()"

# From a file, with arguments
azul exec ./scripts/scaffold.luau --args '{"service":"ReplicatedStorage","name":"Shared"}'

# Machine-readable output for agents and CI
azul exec ./scripts/audit.luau --json
```

Return values come back structurally encoded rather than stringified, so a
`Vector3` arrives as `{"__type":"Vector3","x":1,"y":2,"z":3}` and an Instance as
`{"__type":"Instance","path":"...","class":"..."}`. The human-readable output
prints them in Luau form; `--json` gives you the raw shape to parse.

Inside the script, arguments arrive as the vararg:

```lua
local args = ...

local folder = Instance.new("Folder")
folder.Name = args.name
folder.Parent = game:GetService(args.service)

return folder:GetFullName()
```

A few things worth knowing:

- **Changes sync normally.** Instances your script creates flow back to disk
  through the usual sync, so `azul exec` is a practical way to generate files.
- **One Undo reverses a run.** Everything a script does is grouped into a single
  ChangeHistory waypoint, named with `--waypoint` if you want a custom label.
- **Exit codes are distinct**: `0` the script succeeded, `1` the script itself
  errored (its message and traceback are printed), `2` it never ran — Studio
  wasn't connected, the run timed out, or the input was invalid.
- If a daemon is already running, `exec` reuses its Studio connection. If not, it
  starts a temporary server and waits for the plugin to connect.
- Scripts run in edit mode in the plugin's security context. `--timeout` caps how
  long to wait (default 30 seconds).

### A note on trust

The daemon binds to `127.0.0.1` by default. The Studio connection is
unauthenticated, so anything that can reach the port can read your project and
run code in Studio. Only pass `--host` to widen that on a network you trust.

## Verifying sync

Live sync is asynchronous, and "it looks synced" is not a debugging strategy.
Three commands make the sync state observable and controllable:

```ps1
# Full health report: per-direction last-sync times, patches in flight,
# patches that FAILED (disk and Studio divergent), and scripts with
# uncommitted Studio drafts. --json for automation.
azul status

# Barrier: flush both directions and return once disk and Studio agree.
# Exit 0 means everything landed; run it before an exec that reads or
# mutates script source instead of sleeping and polling.
azul sync --wait

# Compare one file on disk against what Studio actually has — both the
# editor text and the committed .Source. Exit 0 in sync, 1 differs.
azul diff src/ServerScriptService/StatsSystem.server.luau
azul diff StatsSystem   # bare script names work too
```

Every disk→Studio patch is acknowledged by the plugin; a patch that fails or
goes unconfirmed is reported loudly by the daemon and shows up in `azul status`
as a failed file, instead of disappearing silently.

`azul diff` also understands **script drafts**: when a script is open in Studio
with uncommitted changes (always the case in Team Create drafts mode), the
editor text and the committed `.Source` differ — sync targets the editor text,
and local playtests run it, but `exec` scripts reading `.Source`, Team Test and
the published game see the committed version. `diff` and `status` tell you when
that's what you're looking at, so a draft is no longer mistakable for a sync
failure.

## Creating instances from the CLI

New files on disk don't round-trip on their own — Azul needs the instance to
exist in Studio first. `azul new` does the whole dance in one command: creates
the instance (missing ancestors become Folders), waits for its file to appear
on disk, and prints the path.

```ps1
azul new ReplicatedStorage.Modules.Inventory ModuleScript
azul new ServerScriptService.Systems.Spawner Script
```

The creation is a single ChangeHistory waypoint, so one Undo reverses it.

## Agent docs

When Azul syncs a Studio session it writes two files into your project root so
coding agents don't have to guess how the project works:

- **`AZUL.md`** — a generated reference covering the directory layout, which
  classes round-trip as files, how to run code with `azul exec`, and the
  command list. It reflects your actual project: the services that synced and
  the current script count.
- **`CLAUDE.md`** — gets a single `@AZUL.md` import line, which Claude Code
  resolves as an inline import.

Both are safe to edit. Generated content lives between
`<!-- azul:generated:start -->` and `<!-- azul:generated:end -->` markers, and a
resync replaces only that block — notes you write above or below it are kept.
If you already have a `CLAUDE.md`, Azul never rewrites it; it appends the
import line once and leaves everything else alone.

Set `"generateAgentDocs": false` in your config (`azul config`) to turn this
off, or `"projectRoot"` to write them somewhere other than the working
directory.

## Recommended Tools & Extensions

### VSCode with Luau-LSP

To get the best experience, use [Visual Studio Code](https://code.visualstudio.com/) with the [Luau Language Server extension](https://marketplace.visualstudio.com/items?itemName=JohnnyMorganz.luau-lsp).

To get IntelliSense working, open your `User Settings (JSON)` from the command palette (`Ctrl+Shift+P` or `Cmd+Shift+P`) and make sure to set up luau-lsp like this:

```json
  "luau-lsp.plugin.enabled": true,
  "luau-lsp.sourcemap.enabled": true,
  "luau-lsp.sourcemap.autogenerate": false,
  "luau-lsp.sourcemap.sourcemapFile": "sourcemap.json",
  "luau-lsp.sourcemap.includeNonScripts": true,
```

This is my recommended setup for Azul projects. That said, Azul is compatible with any IDE or text editor that can edit `.luau` files. Luau-LSP is also available for other editors like [Neovim](https://github.com/lopi-py/luau-lsp.nvim).

### VSCode with Verde

[Verde](https://marketplace.visualstudio.com/items?itemName=Dvitash.verde) is a VSCode extension that mimics the Roblox Studio Explorer and Properties windows. It works great alongside Azul to provide a seamless development experience.

## Contributing

Contributions are welcome! Please open issues or pull requests on GitHub. I want to make Azul the best it can be for myself and anybody who wants to use it.
