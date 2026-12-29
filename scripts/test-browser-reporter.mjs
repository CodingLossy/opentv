import { writeFileSync } from 'node:fs';
import { tap } from 'node:test/reporters';

// Never match rendered output. An assertion can include crash text in its
// expected value or stack. Selector, navigation and test timeouts stay red.
function transient(error) {
  if (error?.failureType !== 'testCodeFailure') return false;
  const cause = error.cause;
  if (cause?.code === 'ERR_ASSERTION') return false;
  if (cause?.name === 'TimeoutError') {
    return /^Timed out after \d+ ms while waiting for the WS endpoint URL to appear in stdout!$/.test(cause.message);
  }
  return cause?.name === 'Error' && /^(?:Page crashed!|Target crashed)$/.test(cause.message);
}

async function* classify(source) {
  const retry = new Set();
  const blocked = new Set();
  const passed = new Set();
  for await (const event of source) {
    const { type, data } = event;
    if (type === 'test:fail' && !data.todo && data.details.error?.failureType !== 'subtestsFailed') {
      const file = data.entryFile ?? data.file;
      if (file && transient(data.details.error)) retry.add(file);
      else blocked.add(file);
    }
    if (type === 'test:summary') {
      if (data.file) {
        if (data.success && data.counts.tests > 0 && data.counts.failed === 0 && data.counts.cancelled === 0) {
          passed.add(data.file);
        } else {
          passed.delete(data.file);
        }
      } else {
        writeFileSync(process.env.OPENTV_BROWSER_REPORT, JSON.stringify({
          retry: [...retry].filter(file => !blocked.has(file)),
          blocked: blocked.size > 0 || data.counts.cancelled > 0,
          passed: [...passed].filter(file => !blocked.has(file)),
          failed: [...new Set([...retry, ...blocked])].filter(Boolean),
        }));
      }
    }
    yield event;
  }
}

// Forward the original events to TAP without installing a third reporter.
export default async function* browserReporter(source) {
  yield* tap(classify(source));
}
