# The app for the Mac and for Linux

What is said here of a Mac holds for Linux too, unless [On Linux](#on-linux) says otherwise.

## Building

```sh
npm install && npx install-electron
npm run hooks   # once: checks before every commit
npm run check   # types and tests
npm run build   # release/mac-arm64/Ledgewick.app
npm start       # without packing, with settings of its own: beside the installed app and not instead of it
```

Without an Apple Development certificate macOS asks about the microphone again after every build.

GitHub builds the packages too: [docs/RELEASES.md](../../docs/RELEASES.md).

## The first start of a downloaded app

The app from a release has no paid signature of Apple. macOS does not know who made it and stops it once. If you trust it:

1. Open the `.dmg`, move Ledgewick to Applications and open it. macOS says that it cannot check the app. Close that window, do not move the app to the
   Trash.
2. System Settings, Privacy & Security, scroll down to Security: click "Open Anyway" beside Ledgewick and enter your password.
   [Apple describes it](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unidentified-developer-mh40616/mac).

After an update macOS does the same again and may ask again for the microphone, the calendar and the rest: without a signature every version is a new app
for it. An app you have built yourself is not stopped.

## Signing

`npm run build` signs with the certificate it finds in the keychain. `npm run build:mac-unsigned` makes the `.dmg` for a release with a signature that names
nobody (`-`), which Apple's processors demand; the hardened runtime is off there, because with it macOS would not let such an app load its own libraries.

To sign releases later one needs the Apple Developer Program (99 $ a year; the name of the account is visible in the app): a "Developer ID Application"
certificate and a key of App Store Connect as secrets of the repository (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`,
`APPLE_API_ISSUER`), and in the job `mac` of `.github/workflows/build.yml` a build without the two last settings of `build:mac-unsigned`, with
`-c.mac.notarize=true` and without `timestamp: none`.

## The first start

A window asks for everything: the server, the model, the name and the character of the companion, who you are and how you want to
talk. Nothing is chosen for you.

The language, Russian or English, is at the top. At the very first start it is that of macOS. The companion, the menus and the window speak the same
one; if the server speaks another, the window offers to change it and shows the download.

The server is looked for on this Mac, at the known addresses, among the computers of Tailscale and of `~/.ssh/config` and nearby in the
network. If there is none, the app installs it: here, or on another computer through the `ssh` of macOS with your keys or a password,
which is kept nowhere. The installation goes on when the window is closed, and after a stop it continues from the same place. A new
server on another computer is always encrypted.

The window can be opened again: it is in the menu. The answers about her and about you are kept by the server, the rest by the app in
`~/Library/Application Support/Ledgewick/settings.json` (edit it while the app is closed). Three fields are only there or first there:

| Field | What it is |
|---|---|
| `wsUrl` | the usual address, `ws://<server>:12393/client-ws`; `wss://` for an encrypted server |
| `cableUrl` | the same server over a direct network cable; empty without one. Tried first |
| `serverCode` | what stood after `#` in the address of an encrypted server. A secret |

`settings.good.json` is a copy from the last good start. It is used if the main file is damaged.

The menu is in the menu bar, in the Dock and on a right click. Everything the app asks macOS for is listed there under the
access to the Mac.

## Your own model and motions

Drop the files on the character or use the menu. The app checks each file and keeps a copy of its own, so the first one may be deleted.
The two are never glued together: any motion fits any model. Without a model the first window offers a ready one; the list is
[shared/ready-models.json](../../shared/ready-models.json).

- **A model:** any `.vrm`, version 0.x or 1.0, or an ordinary `.glb` with the skeleton of a person (Mixamo, Blender, Character Creator), which
  the app turns into a `.vrm` by itself. An `.fbx` has to be saved as `.glb` first, in Blender for example. A model from VRoid Studio also gets
  the faces it lacks (a smirk, boredom, shyness and so on). Clothes can be changed in the menu only if the model was prepared for that;
  otherwise another outfit is another `.vrm`. Incognito has a model of its own, of an adult character: `.alt.vrm`
  in the folder `models`, or the path in `incognitoModel` of the settings. The names of the clothes in the menu come from the model, those of the
  ready one from the packs; `wardrobe.json` in `models` may give others: `{"clothes/coat": "Raincoat"}`.
- **Motions:** `.fbx` from Mixamo, `.vrma`, `.glb`, `.bvh`, many at once or a whole folder. The name of the file says what the motion is for
  (`Waving.fbx`); with another name it becomes a new motion. A looped one stays in place and its end is joined to its beginning. The old one
  can be taken back at any time.

They lie in `models` and `motions` beside the settings. More about motions, their names and format: [docs/MOTIONS.md](../../docs/MOTIONS.md).

## The voice on the Mac

`native/tts_worker.py` speaks with Qwen3-TTS (Russian and English) and Fish Audio S2-Pro (Swedish, not for commercial use), in the voice of a
sample: 5 to 15 seconds of one person without noise, and the words said in it. Take only a voice you have the right to use.

The window of the first start does all of it, "Set up again" in the menu opens it later: choose a recording for the usual mode, incognito
and the lesson, correct the words that were heard in it, listen, save. The earlier voices go to `before` beside the samples and can be
taken back there. The same by hand:

```sh
npm run voice -- ru sample.m4a "The words in it."   # en: for English, sv: for the lesson, ru-dark: for incognito
npm run voice -- ru-male sample.m4a "The words."     # en-male: for a man or anybody who speaks of himself in the masculine
```

Everything is in `~/Library/Application Support/Ledgewick/tts/`. The words the voice stresses wrongly go into `stress.txt` there, with
the stressed vowel in capitals: `мАша мАши мАше`. The window of the first start adds your name to it.

Without it the server speaks.

## When a phrase is over

After 0.8 s of silence the app asks for the words said so far, from the Mac or from the server (`POST /hearing`, nothing is kept). The recognizer puts a full
stop or a question mark after a finished thought: such a phrase is sent at once. After "set a timer for" there is no mark, and she waits until 2.5 s.
Without words, or if they take longer than 0.7 s, 1.5 s of silence decide. Whoever goes on speaking is not cut off: the pieces become one phrase. The lesson
always waits 1.8 s. The rule is in `src/renderer/phrase-end.ts`.

## Speech recognition on the Mac

In the menu, "Speech recognition". The app copies the model from the server (220 MB for Russian, 640 MB for English) into `hearing` beside the settings and
sends the server words instead of sound. The text is the same and the speed too; it helps when the server is far away or slow. The lesson is always
heard by the server.

## What it may do on the Mac

The tools are described once, in [shared/mac-tools.json](../../shared/mac-tools.json); the rules are in
`src/main/mac-policy.ts`. The model gives commands, and a letter or a page it has read may influence it, so the rules decide:

- letters are never sent, only drafts are opened;
- files are written only into allowed folders, a replaced one goes to the Trash;
- hidden files, keys and `~/Library` are closed;
- replacing a file, an important button, a program or a script, and any action after reading foreign text need a "yes" in a
  window that shows facts from the screen and not the model's words.

## Cooking together

"What can I cook from chicken and rice?" With "Ask Claude" or "Ask Gemini" on she finds real recipes, offers up to three, reads the ingredients and
then one step at a time. Say "next", "back", "repeat", "ingredients", "stop cooking", or ask anything about the dish.

- **She never makes a recipe up.** The search gives only addresses, your server downloads those pages and reads out their own words. A page that
  does not describe its recipe for search engines, or has more than 20 steps, is left out. If none is left, she says so.
- What leaves the house: the dish, the products and what must not be in it, without your name. The sites of the recipes see the address of your server.
- If a step takes time, she offers a timer. "Set a timer for ten minutes", "how long is left" and "cancel the timer" work without a recipe too.
  Timers live in the app: they ring without the server, also in Quiet, and the computer does not fall asleep by itself meanwhile. Quitting the app ends them.
- What you do not eat comes from her memory. **With an allergy check the ingredients yourself**: a program that compares words can miss something.
- After the last step she asks whether you liked it and remembers the answer. In incognito she searches only if you tell her to, and remembers nothing.

## Expenses in Flowly

If [Flowly](https://github.com/Tihoxodka/Flowly), a budget app, is on the same computer, she writes down what you spent: "I spent 12 on coffee". Open
Flowly once, and she finds it by itself, there is nothing to set up. The next times it may be closed: the expense waits and appears when it is opened.

- Flowly tells the currency and the names of its categories and accounts in `companion/plan.json` beside its data. They go to your own server, so
  that the model chooses among real ones. Your spending and balances are not read.
- Every expense is a file in `companion/inbox`; Flowly checks it, writes it down and offers "Undo".
- She only adds expenses. Changing and deleting them, income and transfers are up to you.
- Without Flowly the model does not hear of any of this.

## On Linux

New, and tried only in containers, not yet on a real desktop: [what was tried](#what-was-tried-on-linux).

```sh
npm install && npx install-electron
npm run start:linux   # without packing
npm run build:linux   # release/: all packages and an AppImage. Needs bsdtar (libarchive) and rpmbuild
```

| System | How to install |
|---|---|
| CachyOS, Arch, EndeavourOS | `sudo pacman -U ledgewick-*.pkg.tar.xz` |
| Ubuntu 24.04 and newer, Linux Mint 22, Debian 12 and newer | `sudo apt install ./ledgewick-*.deb` |
| Fedora | `sudo dnf install ./ledgewick-*.rpm` |

A package names what it needs. For the AppImage install it yourself, here by the names of Arch: `python python-gobject python-dateutil python-pillow python-xlib at-spi2-core
libpulse libnotify poppler ffmpeg tesseract tesseract-data-eng tesseract-data-rus`. For documents of Word also `libreoffice-fresh`, for pictures of the
screen what the desktop has: `spectacle` in Plasma, `grim` in Hyprland and Sway, the portal elsewhere.

| What | How it is on Linux |
|---|---|
| Her window | goes through XWayland: a window of Wayland may not choose its place. The app adds `--ozone-platform=x11` by itself |
| Windows she sits on | KWin, Hyprland, Sway, any desktop on X11, Cinnamon of Mint among them. GNOME on Wayland tells only an extension: the app offers to add its own, `native/linux/gnome`, and it works after the next login. Without it she stays at the bottom, and the empty place around her takes the clicks too |
| Letters | Thunderbird: its search index is read, so "Global search and indexer" has to be on, and a new letter appears when Thunderbird has indexed it. A draft opens in any mail program |
| Pages and tabs | through the accessibility of the desktop. Firefox and its relatives as they are. Chromium, Chrome, Brave and others only when started with `--force-renderer-accessibility`, and their fields cannot be filled |
| Reminders and the calendar | `.ics` files in `~/.local/share/calendars`, which KOrganizer, Merkuro, khal and vdirsyncer read. The app itself reminds of what she has written down |
| Other programs | labels, buttons and fields through the same accessibility (Qt and GTK) |
| Messages of a phone | none |
| Permissions | the system has nothing to switch on. The menu shows what is missing: a program or a package |
| Her voice | the server speaks: the voice on the computer itself needs a processor of Apple |
| The last clicks in a picture of the screen | not shown |
| The icon beside the clock | GNOME shows none without its extension AppIndicator. Ubuntu has it, Fedora and Debian do not: there the menu is a right click on her |
| The questions of the system | she hides while one is open: it would be under her |
| The shortcut for the chat | Wayland may not give it to her outside her own windows. A click on the icon in the tray does the same |

`src/main/system.ts` knows the system. The helpers in `native/linux` are programs in Python with the names, questions and answers of the Swift ones.
All texts are written for a Mac; `packs/languages/<id>/linux.json` says what they become on Linux, for the app and for the model alike: the app
names its system to the server in the header `X-Ledgewick-System`. A new text with "Safari" or "Mac" in it may need a line there, a test looks for it.

### What was tried on Linux

In containers without a video card, one screen, no server:

| System | What was tried |
|---|---|
| KWin 6.6 of Plasma | the edge of a window, dragging, clicks past her, the menu, the chat, the first window, the question before a dangerous action, files, a Word document, a reminder with its notification, windows and fields of Kate and Zenity, tabs and a page in Chromium, the packed app |
| Ubuntu 26.04, GNOME 50 | the question about the extension and its installation, sitting on a window that moves, dragging, the menu |
| Ubuntu 24.04, GNOME 46 and Cinnamon 6.0 (the base of Mint 22) | `apt install` of the `.deb`, the packed app with the sandbox, sitting on a window that moves; the menu and the icon in the tray in Cinnamon |
| openbox on X11 | the start and the window |
| Fedora, Debian, CachyOS itself | nothing: only the packages were built, the names Fedora needs were compared with its catalogue |

Not tried: a real computer with any of them, a talk with a server, the microphone and hearing in the app, a picture of the screen by
Spectacle or GNOME itself, Firefox, Thunderbird with real letters, several screens and scaling, Hyprland and Sway, videos watched
together, the installation of a server from the app on Linux.

Good to know before changing something there:

- Electron chooses Wayland or X11 before our code runs, so the app starts itself once more with the flag, with `spawn` and not with
  `app.relaunch`: that forbids the new process more rights, and the sandbox of the packages does not start.
- The menu belongs to an invisible window of one point. Hers never takes the keyboard, and XWayland does not hear a click on a window of
  Wayland: the menu would not close.
- The extension for GNOME runs in GNOME 45 to 50. It answers only the program that asks, while that is there. Debian 12 has GNOME 43: there
  she stays at the bottom, or the person chooses the session on X11.
- Windows of GTK on X11 count their shadow as their own; it is taken off (`_GTK_FRAME_EXTENTS`), otherwise she sits in the air.

## Where things are

| File | What it does |
|---|---|
| `src/main/index.ts` | start, the window, the menu, screenshots |
| `src/main/setup-window.ts`, `src/setup.ts`, `src/renderer/setup.ts` | the window of the first start |
| `src/renderer/setup-portrait.ts` | the portrait and the outfits for pictures, in the step "Model" of that window |
| `src/main/find-servers.ts`, `src/servers.ts` | the search for servers, what the installer says |
| `src/main/server-installer.ts`, `src/main/shell.ts`, `native/probe.sh` | the installation of the server here or through SSH. The files are packed by `tools/server-bundle.mjs` |
| `src/main/connection.ts`, `src/server-code.ts` | which address of the server to use, whether it is the right server |
| `src/main/mac-policy.ts`, `mac-assistant.ts`, `mac-questions.ts`, `confirm.ts` | rules, actions and questions of the Mac tools |
| `src/main/mail-index.ts`, `mail-file.ts` | letters from the files of Mail, read-only: asking Mail itself makes its window stand still |
| `src/main/mac-files.ts`, `mac-mail.ts`, `mac-safari.ts`, `mac-xlsx.ts`, `mac-run.ts` | files, Mail, Safari, tables, helpers |
| `src/main/chat.ts`, `src/main/pictures.ts`, `src/renderer/picture-message.ts` | the talk in a window, the pictures she has drawn: kept in `pictures` of the app's data, those of incognito only in memory |
| `src/main/flowly.ts` | expenses for the app Flowly |
| `src/renderer/timers.ts` | kitchen timers |
| `src/main/search.ts`, `agy.ts`, `claude.ts` | questions to Gemini and Claude on the user's subscription |
| `src/main/mlx-tts.ts`, `src/main/voice-samples.ts`, `src/renderer/local-voice.ts` | the voice on the Mac and its recordings |
| `src/main/ears.ts`, `src/main/ears-worker.ts` | speech recognition on the Mac |
| `src/renderer/conversation.ts` | the protocol, the queue of lines, interruptions |
| `src/renderer/character.ts`, `motion.ts`, `work-pose.ts`, `gestures.ts`, `roam.ts` | the model, its movements, the arms while she works, when to make them, walks |
| `src/main/model-import.ts`, `model-convert.ts`, `motions.ts`, `motion-files.ts`, `src/renderer/vrma.ts`, `src/skeleton.ts` | the person's own model and motions |
| `src/motion-roles.ts` | what the motions are for, by which names of files, and which one comes instead of a missing one |
| `src/main/news.ts` | new messages and letters: what has come since the last ones she told about |
| `src/renderer/news.ts` | when to tell about them |
| `src/renderer/proactive.ts` | when to speak first and when to tease |
| `src/i18n/index.ts` | `t('key')`: every text comes from [packs/languages](../../packs/languages), `app.json` |
| `native/*.swift` | windows and text recognition, clicks, Reminders, Calendar, Messages, system sound |
| `native/linux/`, `src/main/linux.ts`, `linux-screen.ts`, `linux-reminders.ts` | the same on Linux, and what a Mac does by itself: search by name, documents, reminders |
| `tools/app-uuid.cjs` | a build step without which macOS takes the app for Electron and closes the local network to it |
| `tools/debug.mjs` | `npm run debug -- doctor`: state of the Mac and the server. Set `LEDGEWICK_SSH_HOST` for the second |
