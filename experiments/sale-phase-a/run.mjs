import { mkdtempSync, mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVendorValidator } from '../../tests/dimo-v3-python.mjs';
import { VENDOR_SPEC_SHA256 } from '../../src/dimo-v3-validate.mjs';
import { receive, python, sha } from './intake.mjs';
import { passB } from './pass-b.mjs';
import { passA } from './pass-a.mjs';
import { current, reviewCsv } from './review.mjs';
import { sales, probes } from './checks.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const localHash = relative => sha(readFileSync(new URL(relative, import.meta.url)));
const frequency = codes => Object.fromEntries(Object.entries(Object.groupBy(codes, c => c)).map(([k,v]) => [k,v.length]));

export async function run() {
  const temp = mkdtempDisposableSync(join(tmpdir(),'sale-phase-a-'));
  try {
    const intake = receive();
    // B finishes and is serialized before even opening a scratch store for A.
    const blind = JSON.stringify(await passB(intake.files, temp.path));
    const main = await passA(mkdtempSync(join(temp.path,'main-')), intake);
    const maskedFiles = { ...intake.files };
    delete maskedFiles['MEALS.xlsx'];
    const masked = await passA(mkdtempSync(join(temp.path,'hidden-')), { ledger: intake.ledger, files: maskedFiles });
    const map = JSON.parse(blind);
    const before = reviewCsv(main.before, intake, map);
    const review = reviewCsv(main.csv, intake, map);
    const vendorHash = localHash('../../vendor/dimo/hotel_contract_v3.py');
    if (vendorHash !== VENDOR_SPEC_SHA256) throw Error('Bản parser Python không khớp hash đã ghim');
    const vendor = runVendorValidator({ ...python, baseArgs:[...python.baseArgs, '-X', 'utf8'] },
      [{ name:'before', csv:main.before }, { name:'after', csv:main.csv }]);
    const cases = sales(review);
    const negatives = probes({ intake, csv: main.csv, review, masked });
    const summary = doc => ({ csvSha256:doc.binding.csvSha256, ...doc.validation,
      status:frequency(doc.links.map(l => l.status)), problems:frequency(doc.findings.map(f => f.code)) });
    const changes = review.links.map((link,i) => ({ hotel:link.hotel, source:link.source, loc:link.loc,
      role:link.role, before:before.links[i].status, after:link.status, records:link.target }));
    const differences = { schema:'sale-diff/1', base:'Raw exporter on RATES.docx only', before:summary(before),
      after:summary(review), changes, originalFindings:before.findings, remaining:review.findings };
    const build = { node:process.version, exporter:localHash('../../src/dimo-v3-export.mjs'),
      validator:localHash('../../src/dimo-v3-validate.mjs'), vendorHash, vendor, sheets:main.sheets };
    const pass = cases.length === 8 && cases.every(c => c.pass) && negatives.every(c => c.pass)
      && vendor.every(v => !v.issues.length) && [before,review].every(v => !v.validation.issues.length && !v.validation.warnings.length)
      && current(review,main.csv,intake,map) && review.reverse.length === review.validation.records
      && review.reverse.every(r => !['UNBACKED','CONFLICT'].includes(r.status))
      && review.links.every(l => ['MAPPED_FOR_TEST','BLOCKED'].includes(l.status));
    return { intake, ...main, review, differences, results:{ schema:'sale-tests/1', pass, build, cases, negatives } };
  } finally { temp.remove(); }
}

function writeOutputs(result) {
  const parent = join(directory, 'reports');
  mkdirSync(parent, { recursive:true });
  const out = mkdtempSync(join(parent,'synthetic-'));
  for (const [file, bytes] of Object.entries(result.intake.files)) writeFileSync(join(out,file),bytes);
  writeFileSync(join(out,'before.csv'),result.before);
  writeFileSync(join(out,'after.csv'),result.csv);
  for (const name of ['review','differences','results']) writeFileSync(join(out,name + '.json'),JSON.stringify(result[name],null,2) + '\n');
  console.log(out);
}

if (import.meta.main) {
  const runResult = await run();
  const { results, differences } = runResult;
  console.table(results.cases.map(c => ({ id:c.request.id, expected:c.expected.total, actual:c.actual.total,
    action:c.actual.action, pass:c.pass })));
  console.log({ before:differences.before, after:differences.after, vendor:results.build.vendor, probes:results.negatives.length });
  if (!results.pass) {
    console.error([...results.cases,...results.negatives].filter(r => !r.pass));
    process.exitCode = 1;
  } else if (process.argv.includes('--write')) writeOutputs(runResult);
}
