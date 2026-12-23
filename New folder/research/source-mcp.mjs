import { readFile, stat, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';

export const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (root, path) => {
  const lookup = relative(root, path);
  return !!lookup && lookup !== '..' && !lookup.startsWith('..' + sep) && !isAbsolute(lookup);
};
const statusOk = new Set(['SAVED', 'ALREADY_SAVED']);
const extensions = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.jpg', '.jpeg', '.png']);
const idPattern = /^[A-Za-z0-9_-]{1,90}$/;

export function readManifest(text) {
  const sources = new Map();
  const unavailable = [];
  let links = 0;
  for (const line of text.replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(Boolean)) {
    const row = JSON.parse(line);
    if (!idPattern.test(row.hotel_id ?? '')) throw Error('MANIFEST_HOTEL_ID');
    const link = { hotelId: row.hotel_id, hotel: row.hotel ?? '', name: row.name ?? '',
      from: row.valid_from || null, to: row.valid_to || null };
    if (!statusOk.has(row.status)) {
      unavailable.push({ ...link, status: row.status, reason: row.reason ?? null });
      continue;
    }
    const extension = extname(row.file ?? '').toLowerCase();
    const digest = row.sha256;
    const file = String(row.file).replaceAll('\\', '/');
    if (!/^[a-f0-9]{64}$/u.test(digest ?? '') || !extensions.has(extension)
      || file !== 'KS-' + row.hotel_id + '/' + digest + extension) throw Error('MANIFEST_FILE_ID');
    links++;
    if (!sources.has(digest)) sources.set(digest, { hash: digest, extension, file, links: [] });
    const source = sources.get(digest);
    if (source.extension !== extension) throw Error('MANIFEST_FORMAT_CONFLICT');
    if (!source.links.some(x => JSON.stringify(x) === JSON.stringify(link))) source.links.push(link);
  }
  return { links, sources: [...sources.values()], unavailable };
}

export async function withContractSource(manifestPath, use) {
  const manifest = await realpath(manifestPath);
  const root = dirname(manifest);
  const catalog = readManifest(await readFile(manifest, 'utf8'));
  const byHash = new Map(catalog.sources.map(source => [source.hash, source]));
  const server = new McpServer({ name: 'dimo-local-downloaded-contracts', version: '1.0.0' });
  const client = new Client({ name: 'contract-research', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const reply = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const annotations = { readOnlyHint: true, openWorldHint: false };
  server.registerTool('list_downloaded_contracts', { annotations },
    () => reply({ ...catalog, manifest: basename(manifest),
      sources: catalog.sources.map(({file, ...metadata}) => metadata) }));
  server.registerTool('get_downloaded_contract', { annotations, inputSchema: { sha256: z.string().regex(/^[a-f0-9]{64}$/u) } },
    async ({sha256}) => {
      const source = byHash.get(sha256);
      if (!source) throw Error('SOURCE_NOT_IN_MANIFEST');
      const actual = await realpath(resolve(root, source.file));
      if (!inside(root, actual)) throw Error('SOURCE_PATH_OUTSIDE_ROOT');
      const info = await stat(actual);
      if (!info.isFile() || !info.size || info.size > 64 * 1024 * 1024) throw Error('SOURCE_SIZE');
      const bytes = await readFile(actual);
      if (hash(bytes) !== sha256) throw Error('SOURCE_HASH_MISMATCH');
      return reply(bytes.toString('base64'));
    });
  try {
    await server.connect(a);
    await client.connect(b);
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw Error('MCP_SOURCE_REJECTED');
      return JSON.parse(result.content[0].text);
    }
    return await use({ catalog: await call('list_downloaded_contracts'),
      original: async sha256 => Buffer.from(await call('get_downloaded_contract', { sha256 }), 'base64') });
  } finally {
    await client.close();
    await server.close();
  }
}
