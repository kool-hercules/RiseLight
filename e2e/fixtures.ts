import { test as base, expect } from '@playwright/test'
import { silence } from './silence'

// Every spec imports `test` from here, so the whole suite runs as a CSP check:
// the e2e server sends the production headers, and any Content-Security-Policy
// violation the page hits fails the test that caused it.
const CSP_LOG = 'riselight-e2e:csp'

export const test = base.extend<{ allowedCspViolations: RegExp | null; cspViolations: string[] }>({
  // A spec that provokes a violation on purpose matches what it expects here.
  allowedCspViolations: [null, { option: true }],
  cspViolations: [async ({ page, allowedCspViolations }, use) => {
    const violations: string[] = []
    await silence(page)
    await page.addInitScript(prefix => {
      document.addEventListener('securitypolicyviolation', event => {
        console.error(`${prefix} ${event.violatedDirective} blocked=${event.blockedURI || 'inline'} source=${event.sourceFile}:${event.lineNumber}`)
      })
    }, CSP_LOG)
    page.on('console', message => {
      const text = message.text()
      // Chromium also logs violations it raises before any page script runs
      // (or for frames), as "Refused to ... Content Security Policy ...".
      if (text.startsWith(CSP_LOG) || /Content Security Policy/i.test(text)) violations.push(text)
    })
    await use(violations)
    const unexpected = violations.filter(text => !allowedCspViolations?.test(text))
    expect(unexpected, 'Content-Security-Policy violations').toEqual([])
  }, { auto: true }]
})

export { expect }
export type { Page } from '@playwright/test'
