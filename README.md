<a id="top"></a>

<p align="center">
  <img src="docs/assets/readme-banner.svg" alt="Ledgewick — A local 3D desktop companion for Mac and Linux, thinking on your own hardware and not in a cloud" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-macOS%2014%2B%20%C2%B7%20Linux-e09a46?style=flat&labelColor=0d121c" alt="Platform: macOS 14+ and Linux" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local%20%C2%B7%20No%20Cloud-4dd4a0?style=flat&labelColor=0d121c" alt="Privacy: 100% Local, No Cloud" />
  <img src="https://img.shields.io/badge/Languages-English%20%C2%B7%20Russian-66c2ed?style=flat&labelColor=0d121c" alt="Languages: English and Russian" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/Licence-MIT-a998f8?style=flat&labelColor=0d121c" alt="Licence: MIT" /></a>
  <img src="https://img.shields.io/badge/Status-Early%20Preview-4a566e?style=flat&labelColor=0d121c" alt="Status: Early Preview" />
</p>

<p align="center">
  <strong>A 3D companion that lives on your desktop — not in somebody's cloud.</strong><br />
  The models that listen, think, speak, look, and remember run on your own hardware.<br />
  No account. No subscription. Nothing collected.
</p>

<p align="center">
  <a href="https://github.com/Tihoxodka/Ledgewick/releases/latest"><img src="https://img.shields.io/badge/Download-Mac%20%C2%B7%20Linux-e09a46?style=for-the-badge&labelColor=0d121c" alt="Download the latest release for Mac and Linux" /></a>
</p>

<p align="center">
  <a href="#see-it-at-work"><strong>See It at Work</strong></a> &nbsp;·&nbsp;
  <a href="#what-it-does">What It Does</a> &nbsp;·&nbsp;
  <a href="#local-by-design">Local by Design</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How It Works</a> &nbsp;·&nbsp;
  <a href="#mac-and-linux">Mac &amp; Linux</a> &nbsp;·&nbsp;
  <a href="#get-started"><strong>Get Started</strong></a> &nbsp;·&nbsp;
  <a href="#project-structure">Project Map</a> &nbsp;·&nbsp;
  <a href="#credits-and-licences">Credits</a>
</p>

> [!NOTE]
> **Early preview.** The author uses Ledgewick every day on a Mac paired with a Linux server. Nobody else has installed it yet, and the Linux app has only run in containers — not on a bare-metal desktop.

---

## See It at Work

### 💬 Ask in plain words — with a safety check

Ask naturally in voice or chat. Before changing anything already in your calendar, Ledgewick shows the old and new time and waits for your confirmation.

<p align="center">
  <img src="docs/assets/companion-talk.gif" alt="A white-haired girl in a sweater and trousers is asked in the chat to move a dentist appointment, shows a question with the old and the new time, and moves it after a click" width="100%" />
</p>

### 👀 Ask about what's on your screen

It only looks at your screen when you ask — and answers back in your language.

<p align="center">
  <img src="docs/assets/companion-screen.gif" alt="The same girl in a jacket and a skirt is asked what a notice in Swedish on the screen says, and answers in English that the water will be off on Wednesday from 9 to 12" width="100%" />
</p>

### 🪟 Lives on the ledges of your windows

Walks along the bottom of your desktop, leaps onto open windows, and sits right on their edges.

<p align="center">
  <img src="docs/assets/companion-walk.gif" alt="The girl in the sweater walks across the desktop, jumps onto a window and sits on its edge" width="82%" />
</p>

### Not Only Anime

Your companion can be a realistic person, a robot, an animal, a wizard, or an anime character. The white-haired girl from the icon is ready to take in the first window, with a sweater, a jacket, trousers and skirts to choose from. Any other `.vrm` works too — and so does any `.glb` with a human skeleton (a head, two arms, and two legs). The same motions carry over to all of them, and lips and facial expressions animate whenever the model includes the shapes for them.

<p align="center">
  <img src="docs/assets/companion-characters.gif" alt="Six characters side by side: a man in a suit, a robot, a fox, a wizard, a tiger and the white-haired girl, each with a gesture of its own" width="100%" />
</p>

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>🤖 <a href="https://www.opensourceavatars.com">Open Source Avatars</a></strong><br />
      Robots, animals, and more <em>(check the licence of each collection)</em>.
    </td>
    <td width="33%" valign="top">
      <strong>🧑 <a href="https://github.com/ffunch/vrm-avatar-maker">VRM Avatar Maker</a></strong><br />
      Realistic people <em>(CC0)</em>.
    </td>
    <td width="33%" valign="top">
      <strong>✨ <a href="https://vroid.com/en/studio">VRoid Studio</a></strong><br />
      Create your own anime-style characters for free.
    </td>
  </tr>
</table>

<sub>The scenes above are staged: the characters, motions, and windows are from the real app, while the desktop and conversations are made up. Character attributions: <a href="#credits-and-licences">Credits &amp; Licences</a>.</sub>

---

## What It Does

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🗣️ Voice &amp; Desktop Presence</h3>
      <ul>
        <li>3D character living directly on your Mac or Linux desktop — walks across windows and perches on their ledges.</li>
        <li>Talks by voice or text chat and remembers past conversations.</li>
        <li>Takes any name and personality you choose. Speaks <strong>English</strong> and <strong>Russian</strong>, plus offers a <strong>Swedish lesson</strong> in Russian.</li>
        <li><strong>Watches videos with you</strong>, hears them in more than 70 languages — recognised by their sound, on your own hardware — and has something to say about them.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🛡️ Help With Your Computer</h3>
      <ul>
        <li>Looks at your screen only when you allow it.</li>
        <li>Works with your reminders, calendar, mail, browser, and local files.</li>
        <li>Writes down what you spent in <a href="https://github.com/Tihoxodka/Flowly">Flowly</a>, if you keep your budget there.</li>
        <li>Cooks with you: finds a real recipe for what is at home, reads it step by step, and sets the timers.</li>
        <li><strong>Hard-coded safety rules</strong> in the app decide what it may do: it never sends an email (only opens a draft) and asks before any risky action.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>⚡ Open Models, Your Hardware</h3>
      <ul>
        <li>Language models via <a href="https://ollama.com">Ollama</a>; speech recognition via <a href="https://github.com/k2-fsa/sherpa-onnx">sherpa-onnx</a>, for videos in other languages <a href="https://github.com/dkaraush/tinyasr">tinyasr</a>.</li>
        <li>Voice runs on the server — or locally in the Mac app, cloned from a short recording you provide.</li>
        <li>Optional local image generation on a server with an NVIDIA GPU.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔒 Private &amp; Customisable</h3>
      <ul>
        <li>Everything stays <a href="#local-by-design">on your own computers</a>.</li>
        <li>Read, correct, or delete what it remembers anytime; <strong>Incognito</strong> keeps nothing of the talk.</li>
        <li>Bring your own <code>.vrm</code> / <code>.glb</code> models, motions (30 included + drag-and-drop), and character texts.</li>
      </ul>
    </td>
  </tr>
</table>

---

## Local by Design

Your voice, conversations, memory, screen captures, mail, and files are processed by open models on **your own computers** — either all on one machine, or split with a second home server. We run no service in between. When the app and server live on different computers, they talk over an encrypted connection, a direct cable, or your own VPN.

### What can leave your network — and when

| Trigger | Default | When | What is sent |
| :--- | :---: | :--- | :--- |
| **Downloads** | `Setup / Add` | During installation, or when adding a model, voice, or language. | Requests for files only — nothing about you |
| **Weather** | `On ask` | When you ask about the weather | The name of the town, to [Open-Meteo](https://open-meteo.com) |
| **A web page** | `On ask` | When you ask about the open page in Safari and Safari does not expose its text | The URL of that page, directly to its own site |
| **Gemini or Claude** | `Off` | **Off by default.** Only if switched on with your own subscription, when the companion doesn't know something | One distilled question from what you said and the window, letter, page, or video it concerns. A filter strips your name, address, phone/bank numbers, and passwords, though it can miss things |
| **Files to Gemini or Claude** | `Ask first` | Only with the same switch on, when you ask for it, and after clicking **"yes"** in a dialog naming the files | The text of those selected files |

> [!TIP]
> Your mail, calendar, and browser continue talking to their own services as before, and links you ask to open simply launch in your browser. **If you find anything else leaving your machine, it is a bug.**

---

## How It Works

<p align="center">
  <img src="docs/assets/readme-architecture.svg" alt="Ledgewick architecture: the desktop app on a Mac or Linux connected to a companion server on the same or another computer" width="100%" />
</p>

Ledgewick has two halves:
1. **The Desktop App** renders the 3D character, listens to your microphone, and integrates safely with your local apps.
2. **The Companion Server** thinks, remembers, and transcribes speech. It runs either on the same machine or on a stronger home computer.

The app automatically discovers the server on localhost, on your LAN, or over Tailscale — or connects by address. If no server is running yet, the app can install one for you.

### Hardware & Assets Checklist

| Component | Requirement | Notes |
| :--- | :--- | :--- |
| **Desktop App** | **Apple Silicon Mac** (macOS 14+) or a supported **Linux** desktop | See the [Mac &amp; Linux matrix](#mac-and-linux) below |
| **Server on Linux** *(fastest)* | `systemd` + **NVIDIA GPU with 12 GB VRAM** *(tested on RTX 3080 Ti)* · ~20 GB disk | ~1 s to first words. Optional image generation adds **+21 GB** |
| **Server on Mac** *(all-in-one)* | **Apple Silicon + 24 GB memory** *(tested on M4)* · ~12 GB disk | Can be the same Mac running the app. Answers start in 2–4 s instead of ~1 s |
| **No NVIDIA GPU** *(fallback)* | CPU or Ollama-supported AMD GPU on Linux | Everything except drawing works, but answers are slower ([details](server/README.md#without-an-nvidia-card)) |
| **3D Character** | Any `.vrm`, or a `.glb` with a human skeleton ([not only anime](#not-only-anime)) | The first launch offers a [ready one](models/ginpatsu) (13 MB) or guides you to VRoid Studio |
| **Custom Motions** *(optional)* | 30 built-in motions included | Drop `.fbx` ([Mixamo](https://www.mixamo.com)), `.vrma`, `.glb`, or `.bvh` directly onto the character ([docs/MOTIONS.md](docs/MOTIONS.md)) |

---

## Mac and Linux

The 3D character, conversations, long-term memory, chat, and safety rules work the same everywhere. Here is where the two platforms differ:

| Capability | 🍎 Mac | 🐧 Linux |
| :--- | :--- | :--- |
| **Maturity** | ✅ In daily use | 🧪 Early — tested in containers (KDE Plasma, GNOME, Cinnamon), not yet on a real desktop |
| **Supported systems** | macOS 14+, Apple Silicon | CachyOS &amp; Arch, Ubuntu 24.04+, Linux Mint 22, Debian 12+, Fedora *(x86\_64)*. Fedora, Debian, and CachyOS packages build, but aren't tested on those distros yet |
| **Sitting on windows** | ✅ Built-in | ✅ Plasma &amp; any X11 desktop · 🧪 Hyprland &amp; Sway (written, untested) · ⚙️ GNOME on Wayland via a small extension the app offers to install |
| **Mail** | Apple Mail | Thunderbird |
| **Browser** | Safari | Firefox &amp; forks; Chrome, Chromium &amp; Brave when launched with a flag |
| **Reminders &amp; Calendar** | Apple Reminders &amp; Calendar | `.ics` files (compatible with KOrganizer, Merkuro, and khal) |
| **Phone messages** | Messages | — *(none)* |
| **Voice (TTS)** | Local in-app *(from a sample you choose)* or server voice | Server voice |

Full Linux guide, including per-desktop limits: **[apps/desktop/README.md#on-linux](apps/desktop/README.md#on-linux)**.

---

## Get Started

### 1. Install the desktop app

**[Download the latest release](https://github.com/Tihoxodka/Ledgewick/releases/latest)** and take the file for your system:

| System | File | How to install |
| :--- | :--- | :--- |
| 🍎 **macOS 14+ (Apple Silicon)** | `Ledgewick-*.dmg` | Move Ledgewick to Applications. The app has no paid Apple signature, so macOS stops it the first time: [how to open it](apps/desktop/README.md#the-first-start-of-a-downloaded-app) |
| 🐧 **Ubuntu, Linux Mint, Debian** | `ledgewick-*.deb` | `sudo apt install ./ledgewick-*.deb` |
| 🐧 **CachyOS, Arch** | `ledgewick-*.pkg.tar.xz` | `sudo pacman -U ledgewick-*.pkg.tar.xz` |
| 🐧 **Fedora** | `ledgewick-*.rpm` | `sudo dnf install ./ledgewick-*.rpm` |
| 🐧 **Other Linux** | `Ledgewick-*.AppImage` | Its system dependencies [must be installed manually](apps/desktop/README.md#on-linux) |

<details>
<summary><strong>🔨 Build it yourself instead</strong> — requires <a href="https://nodejs.org">Node.js</a> <em>(project builds use v26)</em></summary>

```sh
git clone https://github.com/Tihoxodka/Ledgewick.git && cd Ledgewick/apps/desktop
npm install && npx install-electron
npm run build          # macOS, requires Xcode Command Line Tools
npm run build:linux    # Linux, requires bsdtar and rpmbuild
```

On a Mac, move `release/mac-arm64/Ledgewick.app` into `/Applications`. On Linux the packages are written to `release`. Full build flags and options: [apps/desktop/README.md](apps/desktop/README.md).

</details>

### 2. Connect or install the server

Launch **Ledgewick**. It scans for a running server and, if none is found, offers to install one on this computer or on a remote machine over SSH (bringing in Python, [Ollama](https://ollama.com), and the recommended models).

> *Note: installing the server from inside the app has not been tested on Linux yet.*

<details>
<summary><strong>🛠️ Manual, Docker, or CPU/AMD server options</strong></summary>

- **One-line install script:** [server/README.md#installing](server/README.md#installing)
- **Docker (Linux):** [server/README.md#in-docker](server/README.md#in-docker) *(the image builds and starts, but has not yet been tested with a real GPU and a live conversation)*
- **Without an NVIDIA card:** [server/README.md#without-an-nvidia-card](server/README.md#without-an-nvidia-card) *(everything except image drawing works, though replies are slower)*

</details>

### 3. Shape your companion

The setup window walks you through picking a **3D model**, who your companion is *(a woman, a man, a dog, a robot…)*, their **name and personality**, and what they should know about you. Switch between **English** and **Russian** at the top of the same window.

### 4. Give them a voice *(optional, macOS)*

The server already ships with a built-in voice. For a more natural custom voice on a Mac, provide a clean **10–15 second recording** in the **Voice** step of setup. Use only a voice you have the right to use.

---

## Project Structure

| Folder | Role |
| :--- | :--- |
| **[`apps/desktop`](apps/desktop)** | Desktop app for Mac and Linux — 3D character renderer, microphone, chat, setup wizard, and OS tools |
| **[`server`](server)** | Companion server — speech recognition, conversation engine, long-term memory, TTS voice, and optional drawing |
| **[`shared`](shared)** | Definitions shared by app and server — tool schemas and where the ready character is downloaded from |
| **[`models`](models/ginpatsu)** | The ready character, its licence, and the script that made its clothes |
| **[`packs`](packs)** | Language packs with all UI/prompt texts and character presets |
| **[`catalog`](catalog)** | Model registry — role, disk size, licence, and checksums |
| **[`docs`](docs)** | Motions &amp; sources ([MOTIONS.md](docs/MOTIONS.md)) and builds ([RELEASES.md](docs/RELEASES.md)) |

GitHub Actions runs automated tests on every code change. The Mac app, Linux packages, and Docker image can be triggered on demand via workflow dispatch — see **[docs/RELEASES.md](docs/RELEASES.md)**.

---

## Credits and Licences

Ledgewick's own code is released under the **[MIT licence](LICENSE)**: use it, modify it, and redistribute it (including commercially), keeping the copyright notice. Third-party components keep their own terms:

| Component | Attribution &amp; Licence |
| :--- | :--- |
| **Server origin** | Started as a fork of [Open-LLM-VTuber](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber) (MIT — notice in [server/LICENSE](server/LICENSE)) |
| **GNOME extension** | [`windows@ledgewick`](apps/desktop/native/linux/gnome/windows@ledgewick) is **GPL-2.0-or-later**, as required by [GNOME extension review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html) |
| **Speech recognition** | Powered by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0), which bundles `espeak-ng` (**GPL-3.0-or-later**). Because of that, the **built** app and Docker image may only be redistributed as a whole under the GPL with source. This repository's source code remains MIT |
| **Speech models** | [GigaAM v4](https://github.com/salute-developers/GigaAM) for Russian (MIT), [Parakeet v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2) for English (CC-BY-4.0), [KB Whisper](https://huggingface.co/KBLab) for Swedish (Apache-2.0) |
| **Videos in other languages** | [tinyasr](https://github.com/dkaraush/tinyasr) and [its models](https://huggingface.co/TelegramMessenger/TinyASR) (Apache-2.0). The authors publish only the source, so the server downloads [our unchanged build](https://github.com/Tihoxodka/Ledgewick/releases/tag/tinyasr-c2e03f2) of it |
| **Built-in motions** | Sourced from the CC0 packs [Universal Animation Library](https://quaternius.com) (Quaternius) and [KayKit Character Animations](https://kaylousberg.itch.io/kaykit-character-animations) (Kay Lousberg), or authored for this project |
| **Swedish vocabulary** | `server/companion/teacher/sv_50k.txt` is from [FrequencyWords](https://github.com/hermitdave/FrequencyWords) (CC-BY-SA-4.0) |
| **Bundled libraries** | The built app includes all licences in `THIRD-PARTY-NOTICES.txt`; for server dependencies see [What is not ours](server/README.md#what-is-not-ours) |
| **Models &amp; voices** | Downloaded separately under their own licences — see [catalog/models.yaml](catalog/models.yaml). **Silero** and **Fish Audio S2-Pro** are **non-commercial use only** |

<details>
<summary><strong>🎭 Showcase character credits</strong> <em>(only the white-haired girl is stored in the repository)</em></summary>

- **Robot, fox, and tiger** — *Polybot*, *Megan The Fox*, and *Cool Tiger* from [100Avatars](https://github.com/toxsam/open-source-avatars) by Polygonal Mind (CC0).
- **Man in a suit and wizard** — created with [VRM Avatar Maker](https://github.com/ffunch/vrm-avatar-maker) (CC0).
- **White-haired girl** — [銀髪ちゃん](https://hub.vroid.com/en/characters/795763340701219720/models/2128180351690906135) by 無名のしろしろ, recoloured and with new clothes ([what was changed and the conditions](models/ginpatsu/README.md)).

</details>

<p align="center">
  <img src="docs/assets/readme-footer.svg" alt="A robot, a person and a fox look out from behind the edge of a window: the companion can be any character" width="100%" />
</p>

<p align="center">
  <sub><a href="#top">↑ Back to top</a></sub>
</p>
