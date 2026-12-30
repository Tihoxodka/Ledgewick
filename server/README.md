# The server

Speech recognition works on the processor (GigaAM v4 for Russian, Parakeet v2 for English), the talking model on the video card through Ollama.
The app speaks by itself; if it does not, the server does it, with Silero in Russian and Kokoro in English.

## Installing

The app does it by itself in the window of the first start, on its own Mac or on another computer through SSH. It needs one of two computers:

- Linux with systemd and an NVIDIA card, 12 GB for the recommended model;
- a Mac with Apple Silicon and 24 GB of memory, it may be the same one the app runs on. There she begins to answer in 2 to 4 seconds
  instead of one, and her first reply after a pause takes about 15 (an M4).

By hand, on that computer:

```sh
sh server/install.sh                # the app is on this computer too
sh server/install.sh --everywhere   # the app is on another one. After @code there is the address for it
```

The script brings [uv](https://docs.astral.sh/uv/), Python and the libraries into the folder of the project, [Ollama](https://ollama.com) if
there is none, and runs `manage.py setup`. It asks for `sudo` on Linux. The app puts the folder into `~/ledgewick-server`, on a Mac into
`~/Library/Application Support/Ledgewick Server`. To choose everything yourself, with uv and Ollama already there:

```sh
sh libraries.sh .venv        # on a Mac: uv sync --frozen --no-dev
.venv/bin/python manage.py setup
```

`setup` downloads the recommended models, asks on which address the app will find the server and which computers may connect,
and offers to start the server with the computer (systemd or launchd, with a copy of the memory every night). It can be run again at any
time: it keeps what is there. `--yes` asks nothing, `--language en` is for a talk in English, `--add lesson`, `--add video` and `--add pictures` bring the additions,
`--help` shows the rest. The lesson is only for people who speak Russian.

```sh
.venv/bin/python manage.py doctor     # what works and what does not, with a hint for every problem
.venv/bin/python manage.py models     # every model: recommended, here, used
.venv/bin/python manage.py use <id>   # download a model and switch to it
.venv/bin/python manage.py restore    # the copies of the memory, and how to put one back
```

The models are in [../catalog/models.yaml](../catalog/models.yaml), each with its size, licence and checksum. A new one is an entry
there. "Recommended" means that it passed our test talks: the prompts are tuned to `gemma4:12b`, and another model may choose the
tools of the Mac wrongly.

Ollama gives a model a short context on a card with less than 24 GB, 4096 tokens, and drops the beginning of a longer talk without
a word. The server notices that and makes the model a second name with 32768 (`llm_config.context`); it takes no place on the disk. If
the model then no longer fits into the video memory as a whole, `doctor` says so.

## Videos watched together

`--add video` brings [tinyasr](https://github.com/dkaraush/tinyasr) and its models of more than 70 languages, 1.3 GB; only the one in use, 35 MB, is in the memory. `companion/video_hearing.py`
decides who listens. The language is found by the sound, once for the whole video, in about the first half a minute of speech; until it is clear at least by half,
nothing is written down. Then a video in the language of the talk is heard by the usual recognizer, a Swedish one by KB Whisper small if the lesson is there,
any other by tinyasr. A new title begins anew, and so do three pieces in a row in another language: an advertisement was first. Without the addition she
understands only videos in the language of the talk.

The library is built by [`.github/workflows/tinyasr.yml`](../.github/workflows/tinyasr.yml), [how to renew it](../docs/RELEASES.md#the-library-for-videos).

## Updating

The app sees that its server is older than itself, says so once and has "Update the server…" in its menu and in the window of the first start. It sends the
files of its own version, and `update.sh` does the rest on the computer of the server:

1. While the old version works, the new one downloads the libraries and the models it needs and reads the settings of the person. If something is wrong, the
   old version has not noticed anything.
2. The service stops. The memory, `private` and `conf.yaml` are copied, the files change places, the new version starts.
3. If it does not answer within four minutes, everything goes back: the files, the libraries, the service, and the memory from the copy. From step 2 on it does
   not need the app: a lost connection does not stop it in the middle.

The memory, the settings, the voices, the models, your own characters and languages stay. A copy from before the update is kept for 7 days beside the nightly ones,
`manage.py restore` lists it. If you have changed files of the server itself, `conf.default.yaml` for example, they are replaced: your own settings belong into `conf.yaml`.

The app updates only what it has installed: the folders `~/ledgewick-server` and `~/Library/Application Support/Ledgewick Server` with their service. Others:

- **Docker.** Take the files of the new version (`git pull`, or the archive of the release) and run the same `docker compose ... up -d --build` as for the installation. The
  volume keeps everything that is yours. There is no way back by itself: for the version before, build from its files. If you start the container from the published image, pull the new one.
- **By hand, from a copy of the repository.** `git pull`, then what you installed it with: `sh server/install.sh` with the same options, or `libraries.sh`, `manage.py setup` and a restart
  of the service. Make a copy of the memory first: `python service/backup.py . <folder>`.

## In Docker

Another way to install it, beside the script and not instead of it: for Linux with Docker and, for an NVIDIA card, the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html). From the top of the repository:

```sh
export LEDGEWICK_ADDRESS=192.168.1.20      # of this computer in your network
export LEDGEWICK_LANGUAGE=en               # or ru, only for the first start
docker compose -f server/docker/compose.yaml up -d --build
docker compose -f server/docker/compose.yaml logs -f server             # the first start downloads about 10 GB of models
docker compose -f server/docker/compose.yaml exec server start-ledgewick code   # paste this into the app. A secret
docker compose -f server/docker/compose.yaml exec server python manage.py doctor
```

- The memory, the settings, the character and the nightly copies are in the volume `ledgewick_data`, the models of Ollama in `ledgewick_ollama`. A new image keeps
  them; `docker compose down -v` deletes them.
- The connection is always encrypted at first. The additions: `LEDGEWICK_ADD="video lesson"`, another talking model: `LEDGEWICK_TALK=<id>`.
- To put a copy of the memory back, stop the server and run it in a container of its own:
  `docker compose -f server/docker/compose.yaml stop server`, then `... run --rm server python manage.py restore <day>`, then `... start server`.
- PyTorch is there in its build for the processor, all it is used for: that makes the image 4 GB smaller. Everything else has the versions of `uv.lock`.
- The image brings no libraries of NVIDIA, [why](#what-is-not-ours). Only the Swedish lesson uses them: with the lesson and an NVIDIA card the start downloads them once, 1.3 GB,
  into the volume. `LEDGEWICK_NVIDIA_LIBRARIES=no` forbids it, the lesson then listens on the processor with a smaller model. Nobody else gets them.
- Without an NVIDIA card Docker refuses the file as it is. Put a second one after it in every command, `-f server/docker/compose.yaml -f server/docker/compose.no-nvidia.yaml`,
  or `compose.amd.yaml` for an AMD card. See [Without an NVIDIA card](#without-an-nvidia-card).
- The clocks of the video card are not raised during a talk: that needs a service of the computer itself.

`tools/checks/docker.sh` tries the image without a video card.

## Without an NVIDIA card

| | Without it |
|---|---|
| Hearing, the voice, the memory, videos watched together | the same: they work on the processor anyway |
| The talk | Ollama takes an AMD card if [it knows it](https://docs.ollama.com/gpu), otherwise the processor: everything works, but she answers **slowly**. How slowly was not measured. A smaller model: `manage.py models` |
| The Swedish lesson | listens on the processor with a smaller model |
| Drawing | not there |

AMD and Intel cards were not tried by us, and `setup` does not see their memory: it takes the recommended model, which wants 10 GB. A Mac with Apple Silicon and 24 GB is a tested
way without NVIDIA: 2 to 4 seconds to an answer. Nobody downloads libraries of NVIDIA without need:
only the lesson uses them, and `setup` brings them, 1.3 GB, if there is the lesson and an NVIDIA card. `LEDGEWICK_NVIDIA_LIBRARIES=no` before `install.sh` or `setup` forbids it.
A server installed before 2026-12-29 keeps what it has.

## The language

One server speaks one language at a time: `language` in `private/profile.yaml`. The app changes it in its window; the server then downloads the
recognizer and the voice (about 1 GB for English) and uses them at once. `conf.yaml` keeps what was chosen for every language apart, under
`languages: <id>`. The memory stays, in the language in which it was written.

A new language is a folder in [../packs/languages](../packs/languages) with the texts, the rules in `companion/languages/<id>` and a recognizer and a
voice in the catalogue. Without its rules it works too, but numbers are read by the voice as they are and questions to the search are off.

## What the app may take over

The app can speak and recognize speech by itself. For the second it takes the files of the model from `GET /hearing` and sends words instead of sound.
Several apps may be connected; the talk, the memory and the tools of the Mac belong to the one in which the person spoke last.

## Starting by hand

```sh
.venv/bin/python run_server.py
```

On Linux the lesson needs the CUDA libraries of the environment:

```sh
N=$PWD/cache/nvidia-libraries/nvidia      # after `uv sync`: .venv/lib/python3.12/site-packages/nvidia
export LD_LIBRARY_PATH=$N/cublas/lib:$N/cudnn/lib
```

## Settings

At the first start the app asks for the name and the character of the companion and for what she should know about you. The answers
go to `private/`, which git ignores, and can be edited by hand while the server is stopped:

| File in `private/` | What it is |
|---|---|
| `profile.yaml` | you: the name, the town for the weather, the time zone, the signature under letters, the number of the emergency service. `profile.default.yaml` explains every field |
| `character/character.yaml`, `usual.md`, `incognito.md` | the character. An empty `incognito.md`: the same one |
| `my_names.txt` | names that never leave for Gemini or Claude, one a line |
| `public_names.txt` | not needed: names that may leave although they were read from a window, the authorities and shops of your country for example. Written like `packs/languages/<id>/public.txt`, read at the start |
| `search_hints.txt` | not needed: lines for the rules by which a question to the internet is written, one a line. For words of your country that recognition writes wrongly: «файненцамт» это Finanzamt |

The working rules (how to use the tools, how to read aloud, digits, emergencies) are not a part of the character: they come from
`packs/languages/<id>/prompts/rules-*.txt` and are added to any text. A character may place them itself with `{mac}`, `{reading}`,
`{speaking}`, `{identity}`, or replace one by a part with the same heading.

`conf.default.yaml` holds the other settings and explains them: the talking model, recognition, the voice, the network. Do not edit
it: write what is different into `conf.yaml` with the same nesting.

`gender` and `kind` in `character.yaml` say who it is: a woman or a man, or with `kind: a corgi` not a human at all. The texts of a
language have both forms where they differ: `{she|he}`.

A ready character is a folder in [../packs/characters](../packs/characters): start the server with `--character <name>`. Each `id`
has a memory of its own. Git ignores every character except the default one.

Do not ask the character to write numbers in words: the model then names wrong hours. It writes digits, and
`utils/spoken_numbers.py` turns them into words for the voice.

## The connection

- **Encrypted**, what `setup` offers when the app is on another computer (`system_config.encrypted`). The server makes a certificate and a key
  of its own in `private/connection/`, and `manage.py code` shows one line, `<address>#<code>`, to paste into the app. The code says which
  certificate is the right one, so nobody can stand in between, and lets the app in. Give it to nobody. To shut everybody out, delete
  `private/connection/key.txt` and restart the server.
- **Open**: only over a direct cable, through a VPN such as Tailscale, or on one computer. Then set `system_config.allowed_clients`.

The variables `LEDGEWICK_LISTEN_ALSO`, `LEDGEWICK_ALLOWED_CLIENTS`, `LEDGEWICK_ALLOWED_HOSTS` and
`LEDGEWICK_APP_HEADER=1` add to the same settings.

## Memory

Everything is in one file, `memory/<id of the character>.db` (SQLite): the talks, facts, plans, a diary and guesses.

- Facts are taken only from the user's own words, after a minute of silence. The important ones are always in the prompt, small
  ones are found by search.
- Guesses are not facts: each shows its sources and becomes a fact only when the user confirms it. After 21 days it disappears.
- The page `/memory` shows everything and lets one correct and delete it. A forgotten record can be restored for 7 days.
- Incognito and the lesson are kept nowhere.
- Every night a copy of the memory, `private/`, `conf.yaml` and your own characters is made, the last 7 are kept. `manage.py restore` lists them,
  `manage.py restore 2026-12-24` puts one back while the server is stopped; the present state is copied first. The app on another
  computer takes the newest copy by itself and keeps the last 7 in `~/Library/Application Support/Ledgewick/copies`. If the computer with the server
  dies, install the server on another one, put a copy into its folder for copies (`manage.py restore` names it) and restore it.
- The words of a talk do not get into the logs. The exception is debugging, switched on in the app: then `logs/` keeps them
  for 7 days, still without contents of letters, pages and files.

## What is not ours

Our code is under the [MIT licence](../LICENSE); [LICENSE](LICENSE) is the notice of Open-LLM-VTuber, from which the server began. The libraries keep their own
licences, each has its text in its folder in the Python environment. `install.sh` downloads them to the person's own computer. The Docker image **passes them
on**, so there more counts:

- **Parts under the GPL are in the image**: [espeak-ng](https://github.com/csukuangfj/espeak-ng) (GPL-3.0-or-later) inside [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx),
  [x264](https://code.videolan.org/videolan/x264) and [x265](https://bitbucket.org/multicoreware/x265_git) (GPL-2.0-or-later) with FFmpeg inside
  [PyAV](https://github.com/PyAV-Org/PyAV), and programs of [Ubuntu](https://packages.ubuntu.com/noble/), `apt-get source <name>` brings their source. The image
  as a whole may therefore be passed on only under the terms of the GPL, with the way to the source; our own files stay under MIT.
- **The libraries of NVIDIA (cuBLAS, cuDNN) are not in it.** Their licence allows passing them on inside a program, but not under an open licence, and the GPL
  asks for exactly that from the whole. `companion/nvidia_libraries.py` downloads them to the person who needs them, under the
  [terms of NVIDIA](https://docs.nvidia.com/cuda/pdf/EULA.pdf). Do not put them back into the image.
- `companion/teacher/sv_50k.txt` is under CC-BY-SA-4.0, the models are under the licences named in `../catalog/models.yaml`.

## Drawing

An addition: `manage.py setup --add pictures`, 21 GB. It needs Linux and an NVIDIA card of 12 GB; `setup` does not offer it to others. **Drawing on a Mac
and on AMD or Intel cards is not supported.** Tested only with an RTX 3080 Ti, and with nothing else on that card.

The person asks in plain words: "draw a lighthouse", "send me a selfie from a cafe", "change into a yellow raincoat". The talking model writes what to
draw, she says that she will be silent for a while, the talking model leaves the video card, the picture is drawn by
[stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp), and the talking model comes back: about 20 seconds without a word. Only one picture is
drawn at a time, none during a lesson. Stop ends a drawing; a phrase said meanwhile waits for it.

- **She herself** needs a portrait first: menu "Set up again…", step "Model". It is made from the 3D model, a real-looking person (or dog, or robot) with its
  features and not a copy of its face. FLUX.2 klein 4B then draws her by the portrait, the full-length picture of what she wears and the description.
  Everything else is drawn by Z-Image-Turbo.
- **Where it is**: the portrait, the outfits and the description in `private/pictures/<character>`, readable only for you. The pictures of the talk
  are not kept on the server; the app keeps them.
- **Incognito**: the picture goes to the app and nowhere else, new clothes are forgotten with the talk, the journal says only that a picture was drawn.
- **What is never drawn**: sexual pictures of anybody, degrading pictures of real people. A character is drawn as an adult whatever the 3D model
  looks like. These rules stand in `packs/pictures/prompts.yaml`, no character text changes them. The talking model judges, so it can be mistaken.
- Only the person's own phrase starts a drawing: never a letter, a page or a file.

`tools/checks/pictures.sh` draws real pictures next to a running server.

## Questions to Gemini and Claude

If the app allows it, the model puts together one question without the history, and `private_in()` in `ask_claude.py` checks it.
Never sent: the user's name in any case, address, bank data, phones, document numbers, passwords; and names, companies and
numbers seen on the screen but not said aloud. The names to hide are asked at the first start, write them in every alphabet you use.

The filter knows Russian, English and Swedish only. It cannot recognize names of friends the user said, nor a password made of ordinary
words.

A recipe is looked for in the same way: the answer is only addresses, `companion/recipes.py` downloads the pages (https, public addresses only) and
`companion/kitchen.py` reads them out. The model does not write a word of a recipe.

## Tests

```sh
uv run pytest   # works in a temporary folder
```

FastAPI stays below 0.142 because later versions bring telemetry libraries. `transformers` serves only the lesson; load models
for it only from `models/`.
