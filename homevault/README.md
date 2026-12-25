# Homevault

An Obsidian-style notes app for a folder of Markdown files that lives on your
own always-on Linux machine. The server runs there and works on the real `.md`
files; iPhone, Mac and Linux open the same app from it and can install it like
any other app.

There is no import and no database. You can keep using Obsidian on the same
folder: outside changes show up in Homevault within a second or so.

## Set up the Linux machine

You need Node.js 20.13 or newer.

```sh
npm install && npm run build   # skip this if you have a dist/ folder already
npm run setup                  # asks for the vault folder and a password
npm run service                # runs it in the background, also after a reboot
```

Homevault now answers on `http://127.0.0.1:4747`, on that machine only.

## Reach it from your other devices

Use [Tailscale](https://tailscale.com/download), which is free for personal use.
It gives your devices a private network and the `https` address that installing
and offline use require.

1. Install Tailscale on the Linux machine, the iPhone and the Mac, and sign in
   with the same account.
2. On the Linux machine run `sudo tailscale serve --bg 4747`. The first time, it
   may show a link for turning on HTTPS.
3. Open the `https://….ts.net` address it prints.

Do not forward the port on your router. `npm run setup -- --host 0.0.0.0` makes
it reachable on your home network without Tailscale, but unencrypted, and
without installing or offline use.

## Install the app

| Device       | How                                                       |
| ------------ | --------------------------------------------------------- |
| iPhone       | Safari: Share, then **Add to Home Screen**                |
| Mac          | Safari: File, then **Add to Dock**; or Chrome's install icon |
| Linux        | Chrome or Chromium: the install icon in the address bar   |

## What it does

- Folders, drag and drop, rename, move, and delete to `.trash`
- `[[Links]]`, `[[Note#Heading|text]]`, `![[embeds]]`, and backlinks. Renaming
  or moving a note updates the links to it
- Tags, properties, callouts, tasks, tables, footnotes, highlights, comments
- Search with `"exact phrase"`, `#tag`, `path:folder`, `file:name`, `-without`
- Graph view and daily notes. The daily note folder and format and the
  attachment folder are read from `.obsidian`
- Autosave. Offline, all notes stay readable and edits are sent later. If a note
  changed in two places, you choose, or keep both

| Shortcut (⌘ on Mac) | Action                    |
| ------------------- | ------------------------- |
| Ctrl O              | Open or create a note     |
| Ctrl E              | Switch reading / editing  |
| Ctrl Shift F        | Search all notes          |
| Ctrl B, I, L        | Bold, italic, checkbox    |
| Ctrl click          | Follow a link while editing |

Not included: Obsidian plugins and themes, canvas files, math and Mermaid
diagrams, tabs, and editing directly in the formatted view.

## Good to know

- Hidden files, and links that lead out of the vault folder, are not served.
- Offline copies are stored on each device. **Settings > Sign out** removes them.
- Renaming, moving, deleting and adding files need a connection.
- Keep backing up the vault folder; this is not a backup.
- Logs: `journalctl --user -u homevault -f`. To change the vault, port or
  password, run setup again and then `npm run service`.

## Development

`npm test` runs the tests. The server has no dependencies; `client/` is bundled
into `dist/` by `npm run build`. `shared/` holds the link and search rules used
by both.
