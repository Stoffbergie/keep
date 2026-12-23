Contract notes for this repo:

- keep is a Rust CLI, one Cloudflare Worker and one R2 bucket. Keep it that way: no accounts and no database. Link previews show public file details or an encrypted-file card. Public mp4, webm and mov files get a Watch here link beside Download, and a link ending in `?watch` opens with the player showing; once-only and encrypted files stay download-only.
- Files are permanent until deleted with their delete token, unless uploaded with `--expires` (`X-Expires`). Expired files stop being served at once and an hourly cron deletes them from R2. `--once` files (also accepted as `--expires once`) are deleted after their first content download; pages, HEAD requests and link previews don't count and never show their contents. `--once` (`X-Once: true`) combines with a timed expiry; the first condition reached wins.
- The CLI surface is `keep [files...]`, `keep get`, `keep ls`, `keep rm` and `keep config`, with `-e`, `-n`, `--expires`, `--once`, `--no-copy`, `-o` and, for `keep ls`, `--hide-keys`. Explicit files take priority over piped input, then the clipboard. Terminal uploads copy links by default; `--no-copy` skips copying for that upload without changing preferences. Agents must use it unless asked to copy links. Captured stdout stays links only and never changes the clipboard. `-` explicitly reads stdin. Downloads save a file by default; `-o -` writes contents to stdout. Validate local inputs, keys and destinations before transferring contents. Add a flag only when a workflow cannot be done without it.
- Encryption happens on the client with AES-256-GCM and the base64url key in the link fragment. Files are streamed as `keep-v2\n`, a 7-byte nonce prefix, then 1 MiB chunks of ciphertext and tag, each with nonce prefix, 4-byte big-endian chunk index and a final-chunk byte. Older files and filenames are a single nonce, ciphertext, tag. Encrypted uploads seal the filename that way, base64url-encoded in `X-Encrypted-Name`, and store `encrypted` as the visible name. The server never sees keys, and the CLI and the download page must stay compatible.
- Uploads respond with the link as text plus `X-Delete-Token`, so `curl -T` stays useful.
- Each IPv4 address or IPv6 /64 network gets 100 file lookups a minute (pages, downloads, previews and deletes); after that it gets 429, so codes can't be guessed. Uploads aren't counted.
- Pages are monospace, monotone and framework-free, with system fonts only. They load no third-party code: the page policy blocks it, and `Cache-Control: no-transform` stops Cloudflare adding its analytics script to them.
- Tests are end-to-end in `test/e2e.test.mjs`. Cover user workflows, not internals. Tests named `property: …` generate their inputs with fast-check and run against their own Worker, because the CLI's requests share one address and its 100 lookups a minute. The CLI's encryption format and link parsing also have proptest properties, run by `cargo test`.

## CI runs on Jog

Jobs whose `runs-on` is `jog`, `jog-4vcpu`, `jog-8vcpu`, `jog-16vcpu`, or `jog-32vcpu` run on Jog (`https://usejog.com`), not on GitHub-hosted machines.
Keep them on Jog: never switch a failing job back to `ubuntu-latest` to make it pass.
If a job fails because a tool is missing, add a step that installs it.
Sizes, prices, and preinstalled tools: https://usejog.com/llms.txt
