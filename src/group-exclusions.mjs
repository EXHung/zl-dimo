import { setting } from './database.mjs';
import { fold } from './runtime.mjs';

export const excludedGroupKey = name => fold(name.normalize('NFKC')).replace(/[^a-z0-9]+/gu, ' ').trim();

export function allowedGroupNames(db) {
  const keys = new Set(setting(db, 'excluded_group_names', []).map(excludedGroupKey));
  return name => !keys.has(excludedGroupKey(name));
}
