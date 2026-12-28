# FAS Vietnamese Translation QA

A GitHub Action that audits the Vietnamese translations in your repository with the
[FAS Vietnamese API](https://faslocalize.com/vietnamese-translation-api) and reports what it finds on the pull request:

- **Annotations** on the lines of your locale files (broken placeholders, wrong terminology, punctuation and spacing
  rules for Vietnamese, untranslated or missing strings, and more).
- **A job summary** with a table per file and the findings.
- **Outputs** (`verdict`, `errors`, `warnings`, …) and an optional **JSON report** for later steps.
- A **failing check** when findings reach the level you choose (`fail-on`).

Formats: JSON (flat, nested, i18next, next-intl, vue-i18n), Flutter ARB, gettext PO, XLIFF 1.2 and 2.x, Android
`strings.xml`, Apple `.strings` and `.xcstrings`, CSV. Monolingual files (JSON, ARB, Android, `.strings`) are paired
with their source-language file by key; bilingual files (PO, XLIFF, `.xcstrings`, CSV) need no source file.

The audit is rules-based (`POST /v1/audit`): the action sends your strings for checking and does not ask for
translations or generated text. It works on every plan, including Free.

## Usage

1. Get an API key at https://faslocalize.com/signup.
2. Store it as a repository (or organization) secret named `FAS_API_KEY`.
3. Add a workflow such as `.github/workflows/vietnamese-qa.yml`:

```yaml
name: Vietnamese translation QA

on:
  pull_request:
    paths:
      - 'locales/**'
  push:
    branches: [main]
    paths:
      - 'locales/**'

# The action needs no token: annotations and the job summary work with read-only permissions.
permissions:
  contents: read

concurrency:
  group: vietnamese-qa-${{ github.ref }}
  cancel-in-progress: true

jobs:
  vietnamese-qa:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: faslocalize/vietnamese-qa-action@<full-commit-sha> # v0.1.0
        with:
          api-key: ${{ secrets.FAS_API_KEY }}
          files: locales/vi/**/*.json
          # The default, shown for clarity: without a key the step FAILS, so a required check never passes unaudited.
          # Public repositories that take pull requests from forks: see "Forks and Dependabot" below.
          require-api-key: true
```

Pin the action to a full commit SHA (shown on the release page), as above, and let Dependabot or Renovate update it.
Organizations that enforce SHA pinning or allow only selected actions must allow `faslocalize/vietnamese-qa-action`.

More examples:

```yaml
      # Several file types; skip generated files; fail on warnings too; keep a JSON report.
      - uses: faslocalize/vietnamese-qa-action@<full-commit-sha> # v0.1.0
        with:
          api-key: ${{ secrets.FAS_API_KEY }}
          files: |
            locales/vi/**/*.json
            locale/vi/LC_MESSAGES/*.po
            app/src/main/res/values-vi/strings.xml
            !locales/vi/generated/**
          fail-on: warning
          report-path: fas-report.json

      # Source files that do not sit next to the Vietnamese ones.
      - uses: faslocalize/vietnamese-qa-action@<full-commit-sha> # v0.1.0
        with:
          api-key: ${{ secrets.FAS_API_KEY }}
          files: i18n/vi/*.json
          source: i18n/source/{file}
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `api-key` | `''` | Your FAS API key, from a secret. When it is empty the step fails, unless `require-api-key` is `false` (see [Forks and Dependabot](#forks-and-dependabot)). |
| `require-api-key` | `true` | Fail when `api-key` is empty. Set it to `false` to skip the audit with a notice instead; the step then **passes** (verdict `skipped`). |
| `files` | (required) | Vietnamese locale files: paths or patterns relative to the repository root, separated by newlines or commas. `*` and `?` match within a name, `**` across directories, `{a,b}` alternatives; `!pattern` excludes. Dot directories (`.git`, `.github`), `node_modules` and symbolic links are never searched. Files of another language that a pattern matches are skipped. |
| `source-locale` | `en` | The language the Vietnamese files were translated from. |
| `source` | `auto` | How to find the source file of a monolingual file: `auto` guesses it from the path (`locales/vi/app.json` → `locales/en/app.json`, `values-vi/strings.xml` → `values/strings.xml`, `vi.lproj` → `en.lproj`, `app_vi.arb` → `app_en.arb`), or a path template with `{dir}`, `{file}`, `{name}`, `{ext}` and `{source-locale}`. For PO files a template can point at the `.pot` file. |
| `fail-on` | `error` | Fail the step when a finding is at or above `error`, `warning`, or never (`none`). |
| `max-annotations` | `10` | Most annotations per level (0 to 50). GitHub shows at most 10 errors and 10 warnings per step; the rest are in the summary and the report. |
| `max-chars` | `200000` | Quota guard: when the files hold more characters (source + target) than this, the step fails and nothing is sent. |
| `report-path` | `''` | Write a JSON report with every finding: a `.json` path in the repository checkout or inside `RUNNER_TEMP`. |
| `api-url` | `https://api.faslocalize.com` | API address. Only `https://*.faslocalize.com` is accepted unless `allow-custom-api-url` is `true`. |
| `allow-custom-api-url` | `false` | Allow another API address (testing only: your key is sent there). |

## Outputs

| Output | Description |
|---|---|
| `verdict` | `pass`, `warn` (warnings only), `fail` (errors), `skipped` (no API key) or `error` (the action could not run). |
| `errors`, `warnings` | Number of findings at that level. |
| `files` | Vietnamese files audited. |
| `segments` | Translated strings sent for audit. |
| `report-path` | Absolute path of the JSON report, when `report-path` was set. |
| `request-id` | Id of the first API request: quote it when you contact support. Only letters, digits, `.`, `_`, `:` and `-` (anything else from the API is dropped). |

Pass outputs to `run:` steps through `env:`, not by writing `${{ steps.<id>.outputs.<name> }}` inside the script:

```yaml
      - name: Show the verdict
        env:
          VERDICT: ${{ steps.fas.outputs.verdict }}
          REQUEST_ID: ${{ steps.fas.outputs.request-id }}
        run: echo "verdict=$VERDICT request=$REQUEST_ID"
```

Findings come from two places: the API's rules, and the action's own pairing checks (`local/missing-translation`
and `local/untranslated` are warnings, `local/extra-key` is a note).

## Forks and Dependabot

- GitHub does not pass secrets to workflows triggered by pull requests from forks, nor (except Dependabot secrets) to
  Dependabot runs. The action then sees an empty `api-key` and, by default (`require-api-key: true`), **fails**: a
  required check can never pass without an audit.
- To let fork pull requests through, set `require-api-key: false` on the `pull_request` workflow: the action then
  prints a notice, sets `verdict` to `skipped` and exits 0. **A skipped run is a success status**, so if this step is a
  required check, every fork pull request passes it unaudited. Keep `require-api-key: true` on workflows that must
  never skip (pushes to `main`), or gate a later step on the verdict:

  ```yaml
      - id: fas
        uses: faslocalize/vietnamese-qa-action@<full-commit-sha> # v0.1.0
        with:
          api-key: ${{ secrets.FAS_API_KEY }}
          files: locales/vi/**/*.json
          require-api-key: false
      - name: Ask a maintainer to audit after merge
        if: steps.fas.outputs.verdict == 'skipped'
        run: echo "::warning::Vietnamese QA was skipped (no API key on this run)"
  ```
- For Dependabot pull requests, add `FAS_API_KEY` as a Dependabot secret too, or let those runs skip.
- **Never use `pull_request_target`** to give fork pull requests your key: that runs untrusted code with your
  secrets. GitHub now blocks `pull_request_target` by default in many public repositories. Use `pull_request` and
  accept that fork runs skip, or audit after merging.
- Do not put `${{ github.event.* }}` values in `run:` scripts of the same workflow.
- Run the action in its own job, as above: other steps of a job can read its environment.

## Data flow and privacy

- The action runs on your runner. It reads only the files you name (inside the checkout, no links out of it, at most
  10 MB each and 64 MB in all; reading stops as soon as `max-chars` is exceeded) and sends one HTTPS request per batch
  to `api.faslocalize.com` with your key in the `Authorization` header.
- What is sent: the source and Vietnamese strings that will be audited, their keys, the comments and notes the file
  holds for them, and the file's path relative to the repository root. Nothing else from the repository, the
  environment or GitHub is sent; the action uses no GitHub token.
- The key is masked in the log before anything else runs, and it never appears in annotations, the summary, outputs
  or error messages. Text from your files and from the API is sanitised before it reaches the log, so a crafted
  string cannot issue workflow commands.
- How FAS Localize processes API data: https://faslocalize.com/privacy#api. Terms: https://faslocalize.com/terms#api.
- Customers who filter egress must allow `api.faslocalize.com:443`.

## Pricing

The action is free; it uses your FAS API plan. Audits meter characters of source plus target text (about 6
characters a word).

| Plan | Price | Allowance |
|---|---|---|
| Free | $0 | 5,000 words a month, audit only |
| Pay as you go | $10, no monthly plan | 10,000 words, valid 12 months |
| Starter | $49 a month | 75,000 words |
| Growth | $99 a month | 250,000 words |
| Scale | $349 a month | 1,000,000 words |
| Top-up | $60 | 100,000 words |
| Enterprise | Priced per customer | |

Current plans and details: https://faslocalize.com/pricing. Use `max-chars`, `paths:` filters and `concurrency`
(as in the example) to keep usage predictable.

## Support and feedback

- Questions, wrong findings and feature requests: open an issue in this repository or write to
  business@faslocalize.com. Quote the `request-id` output.
- Security problems: see [SECURITY.md](SECURITY.md).
- API documentation: https://faslocalize.com/docs. This action: https://faslocalize.com/docs/ci.

## Development

```sh
npm ci
npm run typecheck
npm test          # unit tests (vitest, one worker)
npm run build     # dist/index.js + dist/licenses.txt, smoke test, leak scan
```

`dist/` is committed: the runner does not install dependencies. Rebuild it after every change to `src/`.

## Licence

MIT. Copyright (c) 2026 FAS Localize. Bundled third-party licences are listed in `dist/licenses.txt`.
