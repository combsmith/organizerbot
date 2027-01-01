const { TOOLS } = require('../../../safety/tests/helpers/install')

/**
 * For `jest.mock('../safety.gs', ...)` in the test files that describe an install
 * from before ADR 0002. They inject partial Apps Script services, so detection
 * cannot run there. It is replaced by its result for an existing install with no
 * new setting. Real detection is tested in adoption-safety.test.js.
 */
module.exports = function asExistingInstall(safety) {
  return {
    ...safety,
    safetyStartRun: () => ({
      ok: true,
      reason: null,
      mode: 'legacy',
      settings: safety.safetyReadSettings(
        TOOLS.classifier,
        'legacy',
        {},
        undefined,
        { log: () => {} }
      ),
    }),
  }
}
