import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withContractSource } from './source-mcp.mjs';
import { readSource, businessText } from './analyze.mjs';

const {values}=parseArgs({options:{manifest:{type:'string'},sha:{type:'string'},part:{type:'string'},
  start:{type:'string',default:'1'},count:{type:'string',default:'25'},ocr:{type:'boolean'}}});
if(!values.manifest||!/^[a-f0-9]{64}$/u.test(values.sha??'')||!values.part)throw Error('USE_--manifest_--sha_--part');
const start=Number(values.start),count=Number(values.count);
if(!Number.isInteger(start)||start<1||!Number.isInteger(count)||count<1||count>80)throw Error('SOURCE_WINDOW_LIMIT');
const tmp=mkdtempDisposableSync(join(tmpdir(),'dimo-inspect-'));
try {
  await withContractSource(values.manifest,async source=>{
    const meta=source.catalog.sources.find(s=>s.hash===values.sha);
    if(!meta)throw Error('SOURCE_NOT_IN_MANIFEST');
    const parsed=await readSource(meta,await source.original(values.sha),tmp.path,values.ocr);
    const lines=parsed.lines.filter(l=>String(l.part??(l.page?'p'+l.page:'image'))===values.part);
    console.log(JSON.stringify({hash:values.sha,part:values.part,positions:lines.length,start,
      lines:lines.slice(start-1,start-1+count).map(l=>{
        const text=businessText(l.text);
        return {loc:l.loc,y:l.y,text:text||undefined,
          cells:text?(l.cells??[]).map(c=>({loc:c.loc,x:c.x,end:c.end,column:c.column,span:c.span,
            value:businessText(c.value??c.s)||undefined})):undefined};
      })},null,2));
  });
}finally{tmp.remove();}
