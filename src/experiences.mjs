import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { identifier } from './collector.mjs';
import { fold, localDate, privateDirectory, sha256 } from './runtime.mjs';

export const experienceCategories = {
  quotation: 'Báo giá & thương lượng',
  reservation: 'Đặt dịch vụ & xác nhận',
  payment: 'Thanh toán & chứng từ',
  changes: 'Đổi, hủy & phát sinh',
  operations: 'Vận hành & phối hợp',
  other: 'Kinh nghiệm khác',
};
export const experienceCategory = z.enum(Object.keys(experienceCategories));
const label = z.string().trim().min(1).max(180);
const detail = z.string().trim().min(1).max(1200);
export const experienceInput = z.strictObject({
  groupId: identifier,
  title: label,
  category: experienceCategory,
  source: label,
  sourceDate: z.iso.date(),
  context: detail,
  lesson: detail,
  checkAgain: detail,
});
const stored = experienceInput.partial({ groupId:true }).extend({ id: z.uuid(), created: z.iso.date() });
const filename = /^[0-9a-f-]{36}\.json$/;

export function listExperiences(dirs, { groupId, term = '', category } = {}) {
  const folder = join(dirs.root, 'experiences');
  let files;
  try { files = readdirSync(folder, { withFileTypes:true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const tokens = fold(term).trim().split(/\s+/u).filter(Boolean);
  const rows = [];
  for (const file of files) {
    if (!file.isFile() || !filename.test(file.name)) continue;
    const row = stored.parse(JSON.parse(readFileSync(join(folder,file.name),'utf8')));
    if ((groupId && row.groupId !== groupId) || (category && row.category !== category)) continue;
    const content = fold([row.title,row.source,row.context,row.lesson,row.checkAgain,experienceCategories[row.category]].join(' '));
    if (tokens.every(token => content.includes(token))) rows.push(row);
  }
  return rows.sort((a,b) => b.sourceDate.localeCompare(a.sourceDate) || b.created.localeCompare(a.created) || a.title.localeCompare(b.title,'vi'));
}

export function saveExperience(dirs, input) {
  const note = experienceInput.parse(input);
  const existing = listExperiences(dirs,{ groupId:note.groupId,category:note.category }).find(item =>
    item.sourceDate === note.sourceDate && fold(item.title) === fold(note.title));
  const hash=sha256(JSON.stringify([note.groupId,note.category,note.sourceDate,fold(note.title)]));
  const id=`${hash.slice(0,8)}-${hash.slice(8,12)}-5${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
  const row = { ...note, id:existing?.id ?? id, created:existing?.created ?? localDate() };
  const folder = join(dirs.root,'experiences');
  privateDirectory(folder);
  const target = join(folder,row.id + '.json');
  const temporary=target + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary,JSON.stringify(row) + '\n',{ flag:'wx',mode:0o600 });
  renameSync(temporary,target);
  return row;
}
