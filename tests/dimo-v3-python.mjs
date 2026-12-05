// Runs CSV text through DIMO's own validator, vendor/dimo/hotel_contract_v3.py, when Python 3 is installed.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VENDOR_PY = join(fileURLToPath(new URL('..', import.meta.url)), 'vendor', 'dimo', 'hotel_contract_v3.py');

export function detectPython() {
  for (const cmd of ['python3', 'python', 'py']) {
    const args = cmd === 'py' ? ['-3', '--version'] : ['--version'];
    try {
      const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (/Python 3\./i.test(out)) return { cmd, baseArgs: cmd === 'py' ? ['-3', '-B'] : ['-B'] };
    } catch {}
  }
  return null;
}

export function runVendorValidator(python, cases) {
  const script = `
import csv, io, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("v3", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["v3"] = mod
spec.loader.exec_module(mod)
payload = json.loads(sys.stdin.read())
out = []
for item in payload:
    rows = list(csv.reader(io.StringIO(item["csv"])))
    recs, issues = mod.parse_rows(rows)
    out.append({
        "name": item["name"],
        "records": len(recs),
        "issues": [{"row_number": i.row_number, "record_id": i.record_id, "message": i.message} for i in issues],
    })
sys.stdout.write(json.dumps(out, ensure_ascii=False))
`;
  const stdout = execFileSync(python.cmd, [...python.baseArgs, '-c', script, VENDOR_PY], {
    input: JSON.stringify(cases),
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}
