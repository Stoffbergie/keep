---
name: keep
description: Shares and retrieves files through the keep CLI, including encrypted links, clipboard sharing, cross-machine transfers, and deleting uploads. Use when a request involves keep.stoff.dev, a Keep link or code, or transferring a file with Keep. Not for developing, deploying, or releasing the keep repository.
---

# Keep

Produce a usable share link or a verified local download. Files remain on the chosen server until deleted or until an expiry set at upload; there are no accounts.

## Choose the input and destination

- Use the file, output, clipboard contents, server and recipient authorized by the request. Resolve missing choices from context; ask only when they change what will be shared or where it goes.
- Prefer an explicit file or pipe in agent runs. Bare `keep` reads the clipboard only when its input is a terminal; use it only for an intentional clipboard-sharing request. Files take priority over pipes, then the clipboard.
- Pass `--no-copy` on every upload, including in terminals and pseudo-terminals, unless the user explicitly asks to copy the resulting links. This preserves the user's clipboard without changing their preferences. Do not use `keep config --copy false` for a one-off automated task.
- Use `--encrypt` for private contents unless the user requires a public file. The full link contains the decryption key: share it only with the intended audience. Encrypted uploads also hide their filename; plain uploads show it publicly, so use `--name` when a sensitive name needs replacing.
- Add `--expires` (`30m`, `12h`, `7d`) when the file is only needed briefly, such as a secret or a one-off transfer. The link stops working once it passes. `--once` deletes it after the first download; combine both for a deadline or one download, whichever comes first. Do not download a one-time upload yourself to verify it: a plain `curl` of the link uses it up, while `curl -I` is safe. The older `--expires once` spelling still works.
- Check `command -v keep` and `keep --help`. If absent, install with `brew install stoffbergie/tap/keep` where Homebrew is available, or with `curl -fsSL https://keep.stoff.dev/install.sh | sh`, which installs into `~/.local/bin` or the folder named by `KEEP_INSTALL_DIR` set on `sh`; run it by its full path if that folder is not on PATH. On Windows, use the download from https://github.com/Stoffbergie/keep/releases. Do not change global preferences to complete a one-off task.
- The default server is `https://keep.stoff.dev`. Preserve an existing `KEEP_URL`; set it per command when the user requests another server. Short codes use that server, while full links specify their own.

## Share

```sh
keep --no-copy ./report.pdf ./notes.txt
keep --no-copy --encrypt --expires 1d --once ./private.env
make 2>&1 | keep --no-copy - -n build.log
```

`-` explicitly reads stdin and cannot be mixed with file arguments. Several files produce one link each; all inputs are checked before uploading. `--name` (`-n`) applies to one input and changes the stored download filename; it does not create a custom URL. Share a directory as one file with `tar -czf docs.tar.gz docs && keep --no-copy docs.tar.gz`. A pipe uploads its actual bytes, including empty input; it cannot infer the original filename.

Capture the returned link when another command needs it:

```sh
url=$(keep --no-copy ./report.pdf)
```

Check the exit status before using the result. Stdout contains one link per successful upload; feedback goes to stderr. Terminal uploads copy links by default. Captured or redirected output already leaves the clipboard alone; still pass `--no-copy` so the command is safe if run in a terminal later.

Let the upload finish before sharing its link. Known-size uploads show estimated transfer time remaining, followed by server confirmation and saving. Piped input has no time estimate while its total size is unknown. Smaller uploads that finish within a second show no progress display.

For intentional clipboard sharing, run `keep --no-copy` in a terminal. Copied files retain their names; text becomes `clipboard.txt` and images become `clipboard.png`. Several files produce several links. `--no-copy` prevents replacing the clipboard with those links; it does not disable reading the requested clipboard input. Do not assume clipboard access in a headless runner or synthesize an empty pipe to request it.

## Retrieve

Without `--output`, downloads save under the original filename and print the saved path, including in captured runs. Choose a destination when the next step needs a known path. Older versions wrote bytes to captured stdout; scripts must now use `-o -` for that.

```sh
keep get "$url" --output ./downloads/
keep get x7k2mzq4 --output ./report.pdf
keep get 'x7k2mzq4#key' --output ./private.env
```

The last example uses a placeholder: retain the real fragment from the supplied encrypted link. A code alone cannot decrypt an encrypted file. Without the CLI, `https://keep.stoff.dev/llms.txt` describes the encrypted format for both directions. Quote complete links and never drop or expose their keys in logs.

An output directory preserves the stored filename; end a new one with `/` and it is created. An explicit output stops if the destination file already exists; choose a fresh path or resolve the collision with the user. Downloads without an output option choose a free filename. The key and output destination are checked before retrieving the contents. Use `--output -` only when the next command intentionally consumes the bytes.

For a cross-machine transfer, upload on the source, download on the destination and compare SHA-256 hashes on both machines. Use the available checksum tool, such as `shasum -a 256` or `sha256sum`. A returned link or successful HTTP response alone does not prove the transferred bytes match. Downloaded files appear at their final path only after completion.

## List and delete

```sh
keep ls --hide-keys
keep rm x7k2mzq4 b8p4ntw6
```

Listing and deletion use local upload history, which contains full links and delete tokens. Use the uploading environment's history; a share link alone is insufficient to delete a file. Delete only uploads covered by the request, including disposable verification uploads. Do not print unrelated history or tokens. `keep ls --hide-keys` lists uploads without the keys that unlock encrypted files; use it unless you need a complete link. If keep rejects the option, it is an older version: offer to upgrade it rather than listing the keys.

## Verify and recover

- For a requested round trip, download to a new path and compare with `cmp` or matching hashes. For encryption, verify the decrypted bytes; fetching ciphertext is insufficient.
- If an upload reports a history-save failure, the file is already uploaded. Preserve its returned link and explain that local listing/deletion was not saved. Do not upload again merely to repair history.
- If clipboard copying fails, use the printed link; the upload still succeeded. If clipboard input is unavailable or disabled, use the intended file or pipe instead. Inspect `keep config` only when diagnosing preferences.
- If a batch stops partway, retain every successful link and retry only the remaining files. Keep already retries transient network failures; avoid blind loops that create duplicate permanent uploads.
- If download fails, do not use a partial file as a completed result. A missing key needs the original complete link; a missing file needs the correct link/server or a new upload from its owner.

Report the resulting link or local path, what was actually verified, and any remaining blocker. Do not claim recipient access, browser decryption or a remote transfer was tested unless it was.
