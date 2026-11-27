import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { identifier } from './collector.mjs';
import { dateSchema, idSchema } from './extraction.mjs';
import { privateDirectory } from './runtime.mjs';

const label = z.string().trim().min(1).max(180);
const detail = z.string().trim().min(1).max(1000);
const source = z.strictObject({ messageId:idSchema, attachmentId:idSchema.optional() });
const price = z.number().int().nonnegative().max(1e12);
const season = z.strictObject({ name:label, from:dateSchema, through:dateSchema })
  .refine(row=>row.from<=row.through);
export const supplierUpdate = z.strictObject({
  groupId:identifier,
  sourceDate:dateSchema,
  classifications:z.array(z.strictObject({ source, categories:z.array(z.enum([
    'contract_announcement','room_rate_sheet','room_policy','property_information','promotion','other',
  ])).min(1).max(4) })).min(1).max(24),
  rateSheets:z.array(z.strictObject({ property:label, source,
    currency:z.string().regex(/^[A-Z]{3}$/u), unit:label.nullable(),
    seasons:z.array(season).min(1).max(24),
    rates:z.array(z.strictObject({ room:label, prices:z.record(label,price) })).min(1).max(30),
  }).refine(sheet=>sheet.rates.every(rate=>Object.keys(rate.prices).length &&
    Object.keys(rate.prices).every(name=>sheet.seasons.some(period=>period.name===name))))).max(8),
  policies:z.array(z.strictObject({ property:label, source,
    category:z.enum(['inclusions','children','holiday','cancellation','payment','reservation','other']),
    detail,
  })).max(30),
});

export function saveSupplierUpdate(db, dirs, input) {
  const value=supplierUpdate.parse(input);
  const allSources=[...value.classifications,...value.rateSheets,...value.policies].map(item=>item.source);
  const message=db.prepare('SELECT 1 FROM messages WHERE id=? AND group_id=?');
  const attachment=db.prepare(`SELECT 1 FROM attachments a JOIN messages m ON m.id=a.message_id
    WHERE a.id=? AND a.message_id=? AND a.revision=m.revision AND a.download_status='stored'`);
  for (const item of allSources) {
    if (!message.get(item.messageId,value.groupId) ||
      (item.attachmentId && !attachment.get(item.attachmentId,item.messageId))) throw new Error('SUPPLIER_SOURCE_SCOPE_MISMATCH');
  }
  const anchor=Math.min(...value.classifications.map(item=>item.source.messageId));
  const folder=join(dirs.root,'supplier-updates',value.groupId);
  privateDirectory(folder);
  const target=join(folder,`${anchor}.json`);
  const temp=target + '.' + randomUUID() + '.tmp';
  writeFileSync(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
  renameSync(temp,target);
  return { classifications:value.classifications.length, rateSheets:value.rateSheets.length, policies:value.policies.length };
}

export function listSupplierUpdates(dirs, groupId, limit) {
  const folder=join(dirs.root,'supplier-updates',identifier.parse(groupId));
  let files;
  try { files=readdirSync(folder,{withFileTypes:true}); }
  catch (error) {
    if (error.code==='ENOENT') return [];
    throw error;
  }
  return files.filter(file=>file.isFile() && /^\d+\.json$/u.test(file.name)).map(file=>
    supplierUpdate.parse(JSON.parse(readFileSync(join(folder,file.name),'utf8'))))
    .filter(item=>item.groupId===groupId).sort((a,b)=>b.sourceDate.localeCompare(a.sourceDate) ||
      b.classifications[0].source.messageId-a.classifications[0].source.messageId).slice(0,limit);
}
