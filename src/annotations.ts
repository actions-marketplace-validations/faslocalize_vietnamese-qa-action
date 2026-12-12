import { findingText, sortFindings, type Finding, type FindingSeverity } from './report.js'
import { oneLine } from './sanitize.js'

/** The annotation functions of @actions/core (they escape %, CR, LF, and also : and , in properties). */
export interface AnnotationProperties {
  title?: string
  file?: string
  startLine?: number
}
export interface AnnotationSink {
  error(message: string, properties?: AnnotationProperties): void
  warning(message: string, properties?: AnnotationProperties): void
  notice(message: string, properties?: AnnotationProperties): void
}

export interface AnnotationResult {
  emitted: Record<FindingSeverity, number>
  suppressed: Record<FindingSeverity, number>
}

/** The message of one annotation: one line, sanitised, with the key first. */
export function annotationMessage(f: Finding): string {
  const key = f.key ? `[${oneLine(f.key, 120)}] ` : ''
  return oneLine(`${key}${findingText(f)}`, 900)
}

/** The properties of one annotation. A file path from a hostile repository is sanitised like any other text. */
export function annotationProperties(f: Finding): AnnotationProperties {
  return {
    file: oneLine(f.file, 400),
    ...(f.line !== undefined && Number.isInteger(f.line) && f.line >= 1 ? { startLine: f.line } : {}),
    title: oneLine(`FAS ${f.ruleId}`, 120),
  }
}

/**
 * Writes at most `max` annotations per level (GitHub shows 10 errors and 10 warnings per step), most severe and
 * earliest first. Findings beyond the cap are counted, and listed in the job summary and the report.
 */
export function emitAnnotations(findings: readonly Finding[], max: number, sink: AnnotationSink): AnnotationResult {
  const emitted: Record<FindingSeverity, number> = { error: 0, warning: 0, info: 0 }
  const suppressed: Record<FindingSeverity, number> = { error: 0, warning: 0, info: 0 }
  for (const f of sortFindings(findings)) {
    if (emitted[f.severity] >= max) {
      suppressed[f.severity]++
      continue
    }
    emitted[f.severity]++
    const message = annotationMessage(f)
    const props = annotationProperties(f)
    if (f.severity === 'error') sink.error(message, props)
    else if (f.severity === 'warning') sink.warning(message, props)
    else sink.notice(message, props)
  }
  return { emitted, suppressed }
}
