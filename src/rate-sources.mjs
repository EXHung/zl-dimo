import { readFileSync, readdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { identifier } from './collector.mjs';
import { dateSchema, idSchema } from './extraction.mjs';
import { fold, paths, privateDirectory, sha256 } from './runtime.mjs';
import { listSupplierUpdates } from './supplier-updates.mjs';

const label = z.string().trim().min(1).max(180);
const sheetId = z.string().regex(/^[A-Za-z0-9_-]{20,100}$/u);
const gid = z.number().int().min(0).max(2147483647);
const tab = z.strictObject({ gid, name:label });
const sourceSchema = z.strictObject({ provider:label, aliases:z.array(label).max(20), spreadsheetId:sheetId,
  title:label.optional(), startTab:gid.optional(), tabs:z.array(tab).max(250).default([]) });
const sourceForm = z.strictObject({ provider:label, aliases:z.string().max(500).default(''), url:z.string().trim().url().max(500) });
export const rateSourceIndex=z.strictObject({groupId:identifier,spreadsheetId:sheetId,title:label,
  tabs:z.array(tab).min(1).max(250)});
const key = value => fold(value.normalize('NFKC')).replace(/[^a-z0-9]+/gu,' ').trim();
const includes = (term, token) => token && (' ' + term + ' ').includes(' ' + token + ' ');
const shared = dirs => dirs.mode === 'live' ? paths('live') : dirs;

function readJson(path) {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function files(folder) {
  try { return readdirSync(folder,{withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function saveJson(path, data) {
  privateDirectory(dirname(path));
  const temp=path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp,JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
    renameSync(temp,path);
  } finally { rmSync(temp,{force:true}); }
}

export const sheetUrl = (id, tabId) => 'https://docs.google.com/spreadsheets/d/' + id + '/edit' +
  (tabId === undefined ? '' : '#gid=' + tabId);

export function saveRateSource(dirs, input) {
  const value=sourceSchema.parse(input);
  const path=join(shared(dirs).root,'rate-sources',value.spreadsheetId + '.json');
  const old=readJson(path);
  const source={...old,...value,tabs:value.tabs.length ? value.tabs : old?.tabs ?? []};
  saveJson(path,source);
  return source;
}

export function saveRateSourceLink(dirs,input) {
  const {provider,aliases,url}=sourceForm.parse(input);
  const link=new URL(url);
  const id=/^\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})(?:\/edit)?\/?$/u.exec(link.pathname)?.[1];
  if(link.origin!=='https://docs.google.com' || link.username || link.password || !id) throw new Error('INVALID_SHEET_LINK');
  const start=new URLSearchParams(link.hash.slice(1)).get('gid') ?? link.searchParams.get('gid');
  if(start!==null && !/^\d+$/u.test(start)) throw new Error('INVALID_SHEET_LINK');
  return saveRateSource(dirs,{provider,aliases:aliases.split(',').map(value=>value.trim()).filter(Boolean),
    spreadsheetId:id,...(start!==null && {startTab:gid.parse(Number(start))})});
}

export function rateSources(dirs, term) {
  const folder=join(shared(dirs).root,'rate-sources');
  const sources=files(folder).filter(file=>file.isFile()&&/^[A-Za-z0-9_-]{20,100}\.json$/u.test(file.name))
    .map(file=>sourceSchema.parse(readJson(join(folder,file.name))));
  return matchRateSources(sources,term);
}

export function matchRateSources(sources,term) {
  const query=term===undefined ? null : key(term);
  return sources
    .map(item=>({...item,matchedTabs:query ? item.tabs.filter(tab=>includes(query,key(tab.name))) : []}))
    .filter(item=>query===null || item.matchedTabs.length || [item.provider,...item.aliases].some(alias=>includes(query,key(alias))))
    .sort((a,b)=>b.matchedTabs.length-a.matchedTabs.length || a.provider.localeCompare(b.provider,'vi'));
}

export function indexRateSource(dirs,{spreadsheetId,title,tabs}) {
  const source=rateSources(dirs).find(item=>item.spreadsheetId===spreadsheetId);
  if(!source) throw new Error('RATE_SOURCE_NOT_REGISTERED');
  const {matchedTabs,...registered}=source;
  saveRateSource(dirs,{...registered,title,tabs});
  return {spreadsheetId,tabCount:tabs.length};
}

const quote = z.strictObject({ room:label, from:dateSchema, through:dateSchema,
  unit:z.enum(['room_night','guest_night','room_stay','guest_stay']), currency:z.string().regex(/^[A-Z]{3}$/u),
  price:z.number().int().positive().max(1e12), occupancy:z.number().int().positive().max(30),
  conditions:label.nullable(),
});
export const rateComparison = z.strictObject({ groupId:identifier,messageId:idSchema, property:label, provider:label,
  received:quote, baseline:quote, spreadsheetId:sheetId, tabId:gid, tabName:label,
  range:z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/u),
  readAt:z.iso.datetime({offset:true}),
});

export function saveRateComparison(db,dirs,input) {
  const item=rateComparison.parse(input);
  const message=db.prepare('SELECT 1 FROM messages WHERE id=? AND group_id=?').get(item.messageId,item.groupId);
  if(!message) throw new Error('SUPPLIER_SOURCE_SCOPE_MISMATCH');
  const source=rateSources(dirs).find(row=>row.spreadsheetId===item.spreadsheetId);
  if(!source || (source.tabs.length && !source.tabs.some(tab=>tab.gid===item.tabId && key(tab.name)===key(item.tabName) &&
    includes(key(item.property),key(tab.name))))) {
    throw new Error('RATE_SOURCE_NOT_REGISTERED');
  }
  const age=Date.now()-Date.parse(item.readAt);
  if(age < -60000 || age > 24*60*60*1000) throw new Error('RATE_SOURCE_REFRESH_REQUIRED');
  const {received,baseline}=item;
  const comparable=received.from<=received.through && baseline.from<=baseline.through && received.conditions && baseline.conditions &&
    ['room','conditions'].every(field=>key(received[field])===key(baseline[field])) &&
    ['from','through','unit','currency','occupancy'].every(field=>received[field]===baseline[field]);
  const difference=comparable ? received.price-baseline.price : null;
  const value={...item, outcome:difference===null ? 'incomparable' : difference===0 ? 'equal' : difference<0 ? 'received' : 'baseline',
    difference, source:source.provider, sourceUrl:sheetUrl(item.spreadsheetId,item.tabId)};
  const id=sha256(JSON.stringify([item.groupId,item.messageId,key(item.property),key(received.room),received.from,received.through,
    received.occupancy,received.unit,item.spreadsheetId,item.tabId]));
  saveJson(join(shared(dirs).root,'rate-comparisons',id + '.json'),value);
  return value;
}

export function publishRateCatalog(dirs) {
  const main=shared(dirs);
  if (main.root===dirs.root) return;
  const scope=relative(dirname(main.root),dirs.root);
  if(!/^scoped-[a-z0-9-]+$/u.test(scope)) return;
  saveJson(join(main.root,'rate-catalogs',scope+'.json'),{scope});
}

export function rateDashboard(dirs,term) {
  const root=dirs.root;
  const locations=[root];
  if(dirs.mode==='live') for(const file of files(join(root,'rate-catalogs'))) {
    if(file.isFile() && /^scoped-[a-z0-9-]+\.json$/u.test(file.name)) locations.push(join(dirname(root),file.name.slice(0,-5)));
  }
  const query=key(term);
  const matches=(...values)=>!query || query.split(' ').every(word=>key(values.join(' ')).includes(word));
  const sheets=[];
  for(const location of locations) {
    const entries=files(join(location,'supplier-updates'));
    if(!entries.length) continue;
    const db=new DatabaseSync(join(location,'dimo.sqlite'),{readOnly:true});
    let names;
    try { names=new Map(db.prepare("SELECT id,name FROM groups WHERE state='active'").all().map(group=>[group.id,group.name])); }
    finally { db.close(); }
    for(const entry of entries) {
      if(!entry.isDirectory() || !identifier.safeParse(entry.name).success) continue;
      const supplier=names.get(entry.name);
      if(!supplier) continue;
      const updates=listSupplierUpdates({root:location},entry.name,15);
      const used=new Set();
      for(const update of updates) for(const sheet of update.rateSheets) {
        const property=key(sheet.property);
        if(used.has(property)) continue;
        used.add(property);
        if(!matches(sheet.property,supplier)) continue;
        const matchingPolicies=updates.flatMap(item=>item.policies).filter(policy=>key(policy.property)===property);
        const policies=matchingPolicies.filter((item,index)=>matchingPolicies.findIndex(other=>other.category===item.category)===index);
        sheets.push({...sheet,supplier,sourceDate:update.sourceDate,policies});
      }
    }
  }
  const comparisons=files(join(root,'rate-comparisons')).filter(file=>file.isFile()&&/^[a-f0-9]{64}\.json$/u.test(file.name))
    .map(file=>readJson(join(root,'rate-comparisons',file.name)))
    .filter(item=>item && matches(item.property,item.provider,item.source)).sort((a,b)=>b.readAt.localeCompare(a.readAt));
  return {sheets:sheets.sort((a,b)=>b.sourceDate.localeCompare(a.sourceDate)).slice(0,50),comparisons:comparisons.slice(0,50),
    sources:rateSources(dirs).map(({tabs,matchedTabs,...item})=>({...item,tabCount:tabs.length,url:sheetUrl(item.spreadsheetId,item.startTab)}))};
}
