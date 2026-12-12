/** A problem with the workflow's configuration or the repository's files: reported as is, the step fails. */
export class ConfigError extends Error {
  override name = 'ConfigError'
}
