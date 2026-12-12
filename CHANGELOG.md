# Changelog

All notable changes to this action. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - unreleased

### Added

- First version: audits Vietnamese locale files (JSON, ARB, PO, XLIFF 1.2/2.x, Android, Apple `.strings` and
  `.xcstrings`, CSV) with `POST /v1/audit` of the FAS Vietnamese API.
- Annotations per file and line (capped per level), a job summary, outputs (`verdict`, `errors`, `warnings`, `files`,
  `segments`, `report-path`, `request-id`) and an optional JSON report.
- `fail-on` (error, warning, none), `max-chars` quota guard, `source` path templates, `!pattern` exclusions.
- Fails when no API key is available (pull requests from forks, Dependabot): `require-api-key` defaults to `true`, so
  a required check never passes unaudited. `require-api-key: false` skips with a notice instead (verdict `skipped`).

### Security

- Red-team fixes before release: legacy `##[command]` sequences and runs of colons in file names and API text are
  broken up before they reach the log; the `request-id` output only carries `[A-Za-z0-9._:-]`; the report is never
  written into a dot directory reached through a committed link or a Windows short name; `max-chars` and a 64 MB
  total-bytes cap stop reading files as soon as they are exceeded; at most 1,000 local findings are listed per file
  (the rest are counted), and huge finding lists no longer overflow the call stack.
- Verification fixes: the run's own API key is redacted from every text the action writes (annotations, the job
  summary, outputs, the JSON report, failure messages), also as its bare 32-character body without the prefix and in
  any case; a request id that holds it is dropped. Bare URLs from files or the API are shown as code in the job
  summary, never as links. An API error code such as `constructor` no longer picks up inherited text.
