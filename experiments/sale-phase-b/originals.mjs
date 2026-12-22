import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { recognizeImage } from '../../src/ocr.mjs';
import { fold } from '../../src/runtime.mjs';
import { withAudit } from './audit-mcp.mjs';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function screen(e,linkedHashes) {
  if (e.refs.length) return 'linked';
  if (linkedHashes.has(e.hash)) return 'duplicate';
  if (/change of hotel management|close sale/.test(e.label)) return 'operations';
  if (/combo|promotion/.test(e.label)) return 'offer';
  if (/\bcruise\b|du thuyen|seoul/.test(e.label)) return 'non_hotel';
  if (/inbound/.test(e.label)) return 'other_market';
  if (e.status==='irrelevant') return 'excluded';
  return 'inspect';
}

export const clean = s=>s.normalize('NFC').replace(/\s+/g,' ').trim();
export const privateLine = s=>clean(s).replace(/[\w.+-]+@[\w.-]+|https?:\/\/\S+|(?<![.,\d])(?:\+?84|0)[1-9](?:[ .()-]*\d){8,10}\b/gi,'[…]');
export const sensitive = s=>/tai khoan|bank account|ngan hang|routing|swift|tax code|ma so thue|passport|ho chieu|cmnd|cccd|nguoi dai dien|fax|hotline|dien thoai|@|https?:|password|token|api.key|\b(?:stk|mst|bank|tel|phone|mobile)\b/.test(fold(s));
export const feeWords = /phu thu|thu them|thu phi|tinh phi|mien phi|khong tinh|khong bao gom|bao gom|bat buoc|ngoai tru|mien neu|toi thieu|it nhat|tre em|tre tu|duoi \d|tuoi|giuong phu|khach thu|nguoi thu|them nguoi|an sang|bua an|an toi|suat an|tiec|tra (?:phong )?(?:tre|muon)|nhan (?:phong )?som|le tet|ngay le|gala|compulsory|mandatory|supplement|surcharge|minimum|additional|extra (?:adult|person|bed)|late check|early check|included|excluding|breakfast|free of charge|\b(?:child|children|foc|dinner|lunch|pax)\b/;
const moneyRe = /(?<![\d.,])(?:\d{1,3}(?:\s*[.,]\s*\d{3}){1,2}|\d{5,8})(?!\d|[.,]\d{3})/gu;
export function amounts(s) {
  return [...s.matchAll(moneyRe)].map(m=>({raw:m[0],amount:Number(m[0].replace(/\D/g,'')),index:m.index}))
    .filter(a=>a.amount>=10000 && a.amount<=99999999);
}
function textRows(items,n) {
  const lines=[];
  for (const it of items.filter(t=>t.str?.trim()).sort((a,b)=>b.transform[5]-a.transform[5])) {
    const x=Math.round(it.transform[4]), y=Math.round(it.transform[5]);
    let row=lines.at(-1);
    if (!row||Math.abs(row.y-y)>2) {
      row={y,cells:[]};lines.push(row);
    }
    row.cells.push({x,end:Math.round(x+it.width),s:it.str});
  }
  return lines.map(({y,cells},i)=>{
    let s='',last=-100;
    for (const c of cells.sort((a,b)=>a.x-b.x)) {
      s+=(c.x-last>1.35?' ':'')+c.s;
      last=c.end;
    }
    return {loc:'p'+n+'L'+(i+1),page:n,y,text:clean(s),cells};
  });
}

async function recognize(root,bytes,n) {
  const result=await recognizeImage({root},bytes);
  return {confidence:result.confidence,lines:result.text.split('\n').filter(s=>s.trim()).map((s,i)=>({
    text:clean(s),loc:(n?'p'+n:'image')+'OCR'+(i+1),page:n,ocr:true}))};
}
const font=fileURLToPath(new URL('../../node_modules/pdfjs-dist/',import.meta.url)).replaceAll('\\','/');
async function pdf(bytes,root,doOcr) {
  const task=getDocument({data:new Uint8Array(bytes),isEvalSupported:false,useSystemFonts:false,
    standardFontDataUrl:font+'standard_fonts/',cMapUrl:font+'cmaps/',cMapPacked:true,verbosity:0});
  try {
    const doc=await task.promise, lines=[],pages=[];
    for (let i=1;i<=doc.numPages;i++) {
      const meta={page:i};
      pages.push(meta);
      try {
        const page=await doc.getPage(i);
        const rows=textRows((await page.getTextContent()).items,i);
        const text=rows.map(r=>r.text).join('\n');
        meta.chars=text.length;
        meta.broken=(text.match(/\uFFFD|\u0000|[\uE000-\uF8FF]/gu)??[]).length;
        meta.images=(await page.getOperatorList()).fnArray.filter(f=>[OPS.paintImageXObject,OPS.paintInlineImageXObject].includes(f)).length;
        lines.push(...rows);
        if (doOcr && (text.length<180 || meta.broken>20 || doOcr==='all')) {
          const scale=Math.min(2,2100/Math.max(...page.view.slice(2)));
          const viewport=page.getViewport({scale});
          const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
          await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
          const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
          let dark=0;
          for(let k=0;k<pixels.length;k+=4) if (Math.min(pixels[k],pixels[k+1],pixels[k+2])<235) dark++;
          meta.inkFraction=dark/(canvas.width*canvas.height);
          const scan=await recognize(root,canvas.toBuffer('image/png'),i);
          meta.confidence=scan.confidence; meta.ocrRows=scan.lines.length;
          lines.push(...scan.lines);
        }
        page.cleanup();
      } catch {meta.error='PAGE_READ_INCOMPLETE';}
    }
    return {physical:doc.numPages,pages,lines};
  } finally {await task.destroy();}
}

export async function readOriginal(buf,root,doOcr) {
  if (buf.subarray(0,1024).includes(Buffer.from('%PDF-'))) return {format:'PDF',...await pdf(buf,root,doOcr)};
  if (buf.subarray(0,2).toString()==='PK') {
    const data=execFileSync('python',['-B',fileURLToPath(new URL('./word.py',import.meta.url))],
      {input:buf,encoding:'utf8',windowsHide:true,maxBuffer:6e6,stdio:['pipe','pipe','ignore']});
    return {format:'Word',lines:JSON.parse(data),physical:null,pages:[]};
  }
  if (/^(ffd8ff|89504e47)/.test(buf.subarray(0,4).toString('hex'))) {
    return {format:'Image',physical:null,pages:[],...(doOcr?await recognize(root,buf,null):{lines:[]})};
  }
  throw Error('UNKNOWN_FORMAT');
}

// Keep extraction blind. No access to saved rates, prior annotations or V3 results inside the reader.
export async function blind(audit,{only,ocr=false}={}) {
  const tmp=mkdtempDisposableSync(join(tmpdir(),'dimo-b-'));
  const docs=new Map();
  const linkedHashes=new Set(audit.list.filter(e=>e.refs.length).map(e=>e.hash));
  try {
    for (const e of audit.list) {
      if (only && !only.includes(e.key)) continue;
      if (!['linked','inspect'].includes(screen(e,linkedHashes))||docs.has(e.hash)) continue;
      let doc;
      try {
        const bytes=await audit.original(e);
        doc=await readOriginal(bytes,tmp.path,ocr);
      } catch (err) {doc={format:'Error',error:err.name,lines:[],pages:[]};}
      docs.set(e.hash,{...doc,key:e.key,hash:e.hash});
    }
    return [...docs.values()];
  } finally { tmp.remove(); }
}

if (import.meta.main) await withAudit(async a=>{
  const docs=await blind(a,{ocr:process.argv.includes('--ocr')});
  for (const d of docs) console.log(d.key,d.format,d.physical??'-',d.lines.length,
    d.lines.filter(l=>amounts(l.text).length).length,d.pages.filter(p=>p.chars<180||p.broken>20||p.error).map(p=>p.page).join(',')||'-',d.error??'');
  console.log('documents',docs.length,'pages',docs.flatMap(d=>d.pages).length);
});
