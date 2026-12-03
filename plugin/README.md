# <span><img src="/docs/assets/logo.png" alt="Azul Logo" height="30"></span> Azul Companion Plugin

## Installation

### Method 0: One command via Azul (Recommended)

If you have the `azul` CLI, build the plugin from source and drop it straight
into your local Studio plugins folder:

```ps1
azul plugin install
```

Then restart Roblox Studio. That's it — no Rojo, no Marketplace, no manual
"Save as Local Plugin".

The plugin source ships with the npm package, so this works on a fresh install
as well as from a repo checkout. It writes `AzulCompanionPlugin.rbxmx` into:

| Platform | Location |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Roblox\Plugins` |
| macOS | `~/Documents/Roblox/Plugins` |
| Linux, Windows build on Wine/Proton (Vinegar) | `<prefix>/drive_c/users/<user>/AppData/Local/Roblox/Plugins` |
| Linux, macOS build on Rosemary (Quadra) | `<prefix>/root/Users/<user>/Documents/Roblox/Plugins` |

On Linux the default prefixes are searched: Vinegar (native and Flatpak),
`~/.wine`, `$WINEPREFIX`, Steam's Proton prefixes, and Quadra's and
Rosemary's own prefixes. `<user>` is the
profile Studio wrote to (`steamuser` under Proton). If more than one install
is found, `install` asks which one to use. Anything relocated can pass
`--plugin-dir <dir>`.

To produce the model file without installing it — for CI, inspection, or to
place it yourself — use `azul plugin build`, optionally with `-o <file>`.

### Method 1: Automatic via Roblox Marketplace

1. Install the plugin automatically using the Roblox Plugin Marketplace: https://create.roblox.com/store/asset/79510309341601/Azul-Companion-Plugin

> If the plugin does not show up, follow the [troubleshooting steps](#troubleshooting).

### Method 2: Manual Install via Place File

1. Download the source code from the [Azul Companion Plugin](https://www.roblox.com/games/132762411481199/Azul-Companion-Plugin) place: (3 dots (⋯) > "Download")
2. Open the downloaded `.rbxlx` or `.rbxl` file in Roblox Studio
3. Right-click the `AzulCompanionPlugin` folder in `ReplicatedFirst` and select **"Save as Local Plugin"**
4. Restart Roblox Studio
5. The Azul icon should now appear in the toolbar

### Method 3: Build into a live Studio session (for contributors)

When you're iterating on the plugin and already have it installed, you can push
source changes into the open Studio session instead of reinstalling:

```ps1
# Move into the plugin directory
cd plugin

# Build the plugin using the generated sourcemap
azul build --from-sourcemap .\sourcemap.json
```

> [!NOTE]
> You must have **the plugin itself already installed** in Studio for this option to work.
> To install it from scratch, use `azul plugin install` ([Method 0](#method-0-one-command-via-azul-recommended)).

Please note that the dependencies already come bundled with the Plugin (`sync/ReplicatedFirst/AzulCompanionPlugin/Packages`). If you wish to modify them, you'll need to manually install the dependencies in your local plugin folder and push the changes back:

```ps1
# Install dependencies
rokit install
wally install

# After modifying dependencies, push the changes to the plugin
azul push -s .\Packages -d ReplicatedFirst.AzulCompanionPlugin.Packages

# Generate Wally package types
# Note: wally-package-types will complain because Azul doesn't include Wally link files, ignore the warnings since it'll still work
wally-package-types --sourcemap .\sourcemap.json .\sync\ReplicatedFirst\AzulCompanionPlugin\Packages\
```

## Troubleshooting

### Plugin not showing up

Roblox is very particular about how plugins are installed. Sometimes, just "getting" the plugin from the marketplace isn't enough. Try the following steps:

1. Restart Roblox Studio
2. Open any game (or create a new one)
3. Go to **Toolbox** > **Inventory**<br/>
   ![alt text](../docs/assets/plugin/toolbox.png)
4. In the dropdown, select **My Plugins**
5. Locate the Azul Companion Plugin and click **Install**
6. The Azul icon should now appear in the toolbar

### Plugin not connecting

- Ensure the daemon is running (run `azul`)
- Check that `HttpService` is enabled:
  - Go to **Home** → **Game Settings** → **Security**
  - Enable **"Allow HTTP Requests"**
- Verify firewall isn't blocking port 8080

### Scripts not syncing

- Click "Toggle Sync" to reconnect
- Check the Output window for error messages
- Restart both the daemon and Studio
