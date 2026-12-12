// Entry point of the FAS Vietnamese Translation QA action (https://github.com/faslocalize/vietnamese-qa-action).
// MIT License, Copyright (c) 2026 FAS Localize.
import * as core from '@actions/core'
import { run } from './run.js'

await run({
  core: {
    getInput: (name) => core.getInput(name),
    setSecret: (value) => core.setSecret(value),
    setOutput: (name, value) => core.setOutput(name, value),
    setFailed: (message) => core.setFailed(message),
    info: (message) => core.info(message),
    error: (message, props) => core.error(message, props),
    warning: (message, props) => core.warning(message, props),
    notice: (message, props) => core.notice(message, props),
    writeSummary: async (markdown) => {
      await core.summary.addRaw(markdown, true).write()
    },
  },
  env: process.env,
  cwd: process.cwd(),
})
