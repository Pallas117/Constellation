import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Process exit status is enforced by pipefail; this also rejects absent/truncated reports. */
export function checkTestResults(text: string, coverage = false) {
  const count = (name: string) => {
    const values = [...text.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))];
    if (values.length !== 1) throw new Error(`Missing or ambiguous test count: ${name}`);
    return Number(values[0][1]);
  };
  const tests = count('tests'), passed = count('pass');
  const failed = count('fail'), cancelled = count('cancelled');
  const skipped = count('skipped'), todo = count('todo');
  if (!Number.isSafeInteger(tests) || tests <= 0 || passed <= 0 || failed !== 0 || cancelled !== 0
    || tests !== passed + failed + cancelled + skipped + todo || /^not ok /m.test(text)
    || !/^TAP version 13$/m.test(text) || !/^1\.\.[1-9]\d*$/m.test(text)) {
    throw new Error('Tests failed, empty, cancelled, or incomplete');
  }
  if (coverage) {
    const rows = [...text.matchAll(/^# all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/gm)];
    if (rows.length !== 1 || !/^# end of coverage report$/m.test(text)
      || !/^# (?!all files\s*\|).+\|\s*[\d.]+\s*\|\s*[\d.]+\s*\|\s*[\d.]+\s*\|/m.test(text)
      || rows[0].slice(1).some((n) => !Number.isFinite(Number(n)) || Number(n) < 80 || Number(n) > 100)) {
      throw new Error('Missing/malformed coverage or below 80% lines, branches, or functions');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkTestResults(readFileSync(process.argv[2], 'utf8'), process.argv.includes('--coverage'));
}
