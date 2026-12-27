# Security policy

## Reporting a vulnerability

Please report security problems privately, never in a public issue:

- GitHub: **Security → Report a vulnerability** in this repository (private vulnerability reporting), or
- email business@faslocalize.com with the subject "Security: vietnamese-qa-action".

Tell us the version or commit, what an attacker can do, and how to reproduce it. We answer within 3 working days and
credit reporters who want to be named.

## Supported versions

The latest release of the current major version (`v0`) gets security fixes.

## Scope

In scope: the action's code (`src/`, `dist/`), its handling of API keys, of repository files and of API answers
(log, annotation and job-summary injection, path traversal, symbolic links), and its dependencies.

The FAS Vietnamese API itself is covered by the same address: business@faslocalize.com.

## If your API key leaked

Revoke it at https://faslocalize.com/console/keys, create a new one, and update the `FAS_API_KEY` secret. Keys are
masked in workflow logs by the action, but rotate a key after any suspected exposure.

## How the action protects you

- The key is masked (`::add-mask::`) before any other step, checked for its format locally, sent only in the
  `Authorization` header and only to `https://*.faslocalize.com` (unless you allow another address explicitly).
- Only files inside the checkout are read: no `..`, absolute paths, symbolic links that leave the checkout, dot
  directories or `node_modules`; at most 10 MB per file and 1,000 files.
- Text from files and from the API is put on one line, stripped of control and bidirectional characters, and has
  `::` broken up before it reaches the log, annotations or the job summary; Markdown, HTML and @mentions are escaped
  in the summary.
- No child processes, no shell, no GitHub token.
