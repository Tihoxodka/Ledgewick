# Builds and releases on GitHub

| What | When | Where the result is |
|---|---|---|
| **Checks**: types and tests of the app, tests of the server | every push to `main` that changes more than documents, every pull request | a green or red mark beside the commit |
| **Build**, by hand | Actions, Build, "Run workflow", tick what to build | at the bottom of the page of the run, for two days |
| **tinyasr**, by hand | only for a new version of [the library for videos](#the-library-for-videos) | at the bottom of the page of the run, for two days |
| **Build**, a release | the same button with "A draft of a release" ticked | a draft on the page Releases, which only those who may write to the repository see |

## A release

1. Raise `version` in `apps/desktop/package.json` (`npm version --no-git-tag-version 0.2.0` there) and in `server/pyproject.toml` and `server/uv.lock`, commit, push. A test
   compares them: by this number the app sees that a server is older and offers to update it.
2. Actions, Build, "Run workflow", tick "A draft of a release". It may be done again for the same version until that is published.
3. In a quarter of an hour the draft has the `.dmg`, the packages for Linux and `SHA256SUMS`. Try them, correct the text, press "Publish release": only then
   GitHub makes the tag.

## What is built

- **The Mac app**, a `.dmg` for Apple Silicon without a paid signature: [what the person sees](../apps/desktop/README.md#the-first-start-of-a-downloaded-app),
  [how to add a signature](../apps/desktop/README.md#signing).
- **Linux**: every target under `linux.target` in `apps/desktop/electron-builder.yml`. A new kind of package is a line there; the workflow takes whatever
  comes out.
- **The server**, a [Docker image](../server/README.md#in-docker). It is always tried (`tools/checks/docker.sh`), and published to `ghcr.io` with a release, but only
  from a public repository. The first image, 0.1.0, was open to everybody at once.

Both apps are started once after packing (`tools/checks/app-starts.sh`): a missing file or a refused signature stops the build.

## The library for videos

The authors of [tinyasr](https://github.com/dkaraush/tinyasr) publish only its source, so the server downloads our build. For a newer one:

1. Write the commit into `COMMIT` in `.github/workflows/tinyasr.yml`, push, Actions, tinyasr, "Run workflow". The page of the run then has the archive, its log the SHA-256.
2. Put the archive into a pre-release of its own named `tinyasr-<commit>`, never into a release of the app: servers of every version take it from there. Do not
   delete the older ones for the same reason.
3. Write the address and the checksum into `catalog/models.yaml`, with the revision of the models that fits, and listen to a few videos.

## What it costs

Public repositories pay nothing for the usual machines. A private one has minutes and 500 MB of storage for files, and a minute on a Mac costs ten times one
on Linux ([prices](https://docs.github.com/en/billing/reference/actions-runner-pricing)). Therefore the Mac app is not built by itself.

The other actions are named by their commit and not by a version, so that nobody can change them behind our back. The versions stand beside them.
