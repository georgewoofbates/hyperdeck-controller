# HyperDeck Controller

A desktop app for using a Blackmagic HyperDeck as a playout machine. Pick a clip, play it, stop it, and watch a big countdown of the time remaining.

It runs on Windows, macOS and Linux. You don't need a terminal, a web browser or Node.js installed.

![Playing a clip](docs/screenshot.png)

## Features

- **Clip list grouped by category** (Colour, TVC, Interviews and Other by default). You can change the categories in Settings.
- **Search as you type.** Use the arrow keys to choose a result and **Enter** to load it.
- **Transport controls** with keyboard shortcuts: **Space**/**L** to play, **K** to stop, **Q** to go to the clip start.
- **Current timecode and remaining time.** The remaining time turns red under a warning threshold you choose. It works whether the deck shows clip timecode or timeline timecode.
- **Live status from the deck.** The app shows the loaded clip and whether it is playing, even when someone presses buttons on the deck itself.
- **Automatic reconnection.** If the network drops or the deck reboots, the app keeps retrying and picks up where it left off.
- **Finds HyperDecks on the network** for you, or you can type the IP address.
- Works fully offline, with nothing loaded from the internet.

## Install

Download the latest installer from the [Releases page](https://github.com/georgewoofbates/hyperdeck-controller/releases):

| System | File | Notes |
| --- | --- | --- |
| Windows | `HyperDeck-Controller-x.y.z-win-x64.exe` | Normal installer, with Start menu and desktop shortcuts. |
| Windows | `HyperDeck-Controller-x.y.z-portable.exe` | No install needed. Runs from a USB stick. |
| macOS | `HyperDeck-Controller-x.y.z-mac-universal.dmg` | Works on Intel and Apple Silicon. |
| Linux | `.AppImage` or `.deb` | |

The app isn't code-signed yet, so your system will warn you the first time:

- **Windows:** SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.
- **macOS:** Right-click (or Control-click) the app, choose **Open**, then **Open** again. Alternatively, go to **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app "is damaged", run `xattr -cr "/Applications/HyperDeck Controller.app"` in Terminal once.

## First run

1. Connect the computer to the same network as the HyperDeck.
2. On the HyperDeck, make sure **Remote** control is enabled. The IP address is shown in the deck's network settings.
3. Open HyperDeck Controller. The Settings window opens automatically.
4. Click **Find HyperDecks on the network**, or type the deck's IP address. Then click **Save**.

The pill in the top-right corner shows the connection status:

- **Green:** connected.
- **Amber:** connecting.
- **Red:** disconnected and retrying. Click it to retry immediately.

## Using it

| Key | Action |
| --- | --- |
| **Space** or **L** | Play the loaded clip (it stops at the end of the clip) |
| **K** | Stop |
| **Q** | Go to the start of the clip |
| **Ctrl+F** or **/** | Find a clip |
| **↑ / ↓**, **Enter** | Choose a search result and load it |
| **Esc** | Clear the search |
| **F5** | Reload the clip list |
| **Ctrl+,** | Settings |
| **Ctrl+Shift+R** | Reconnect |

On a Mac, use **⌘** instead of **Ctrl**. Shortcuts are ignored while you're typing in the search box, so typing "lake" won't start playback.

Click any clip to load it. The loaded clip is outlined blue, or green while it's playing.

The **View** menu has **Always on Top**, which keeps the controller above other windows, and zoom controls for larger text.

### Clip categories

In **Settings → Clip categories**, each category has:

- a name,
- a colour,
- one or more keywords.

A clip goes into the first category whose keyword appears anywhere in its name (case doesn't matter). Anything that matches no category goes into **Other**. Use the arrows to change which category takes priority.

### Frame rate

The app reads the frame rate from the deck's video format. If the countdown looks wrong, set the frame rate manually in Settings.

## Troubleshooting

- **"Connection refused" or "Cannot reach":** check the IP address, the network cable, and that the computer and deck are on the same subnet.
- **"Remote control is disabled":** turn on remote control in the deck's setup menu.
- **"Another controller may already be connected":** older HyperDecks accept only one control connection at a time. Close other control software (ATEM, Companion, another copy of this app) and click retry.
- **Logs:** choose **Help → Open Log Folder**. Send the `main.log` file along with any bug report.

Settings are stored in a `settings.json` file. Open its folder with **Help → Open Settings Folder**.

## Development

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
npm run mock     # terminal 1: a simulated HyperDeck on 127.0.0.1:9993
npm start        # terminal 2: the app (enter 127.0.0.1 in Settings)
```

| Command | What it does |
| --- | --- |
| `npm test` | Unit and integration tests (protocol, timecode, settings, reconnects) against the simulated deck |
| `npm run test:e2e` | Launches the real app and drives it with Playwright. On headless Linux, use `xvfb-run -a npm run test:e2e`. |
| `npm run lint` | ESLint |
| `npm run dist` | Builds installers for the current OS into `dist/` |

### Project layout

```
src/main/                  Electron main process (Node.js)
  main.js                  window, menus, IPC, app lifecycle
  controller.js            turns HyperDeck traffic into app state
  hyperdeck/protocol.js    HyperDeck Ethernet Protocol parser/serialiser
  hyperdeck/client.js      TCP client: command queue, timeouts, keep-alive, auto-reconnect
  timecode.js, clips.js    timecode maths, clip parsing, remaining-time calculation
  settings.js              validated, atomically-saved settings
  discovery.js             Bonjour/mDNS discovery
src/preload/preload.js     the only bridge between the page and the app
src/renderer/              the UI (plain HTML/CSS/JS, no frameworks, no CDN)
tools/mock-hyperdeck.js    HyperDeck simulator for development and tests
test/, e2e/                tests
```

## Releasing a new version

Releases happen automatically when the version number changes:

1. Change `"version"` in `package.json`, for example to `2.1.0`, and get the change onto `master`.
2. GitHub Actions sees a version that hasn't been released yet. It runs the tests, builds the Windows, macOS and Linux installers, attaches them to a **draft** release, and tags the commit `v2.1.0`.
3. Open the Releases page, check the draft, and click **Publish**.

Pushes to `master` that don't change the version don't build anything. If a build fails, nothing is tagged, so fix the problem and push again to retry. To get installers without making a release, run the **Release** workflow by hand from the Actions tab and download the artifacts.

## Contributing

Pull requests are welcome. For major changes, please open an issue first to discuss what you would like to change.
