import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { addGroup, ingest, openStore, setSetting } from '../src/database.mjs';
import { saveRateSource,rateDashboard } from '../src/rate-sources.mjs';
import { paths, project } from '../src/runtime.mjs';

test('MCP stdio lifecycle, schema, strict tools, paged messages, images, ACL and reconnect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dimo-mcp-'));
  const mode = 'mock';
  const dirs = paths(mode, root);
  const db = openStore(dirs);
  const spreadsheetId='SourceMock1234567890123';
  saveRateSource(dirs,{provider:'N25 Test',aliases:['N25'],spreadsheetId,startTab:152,tabs:[{gid:152,name:'Cơ sở Hoa Mẫu'}]});
  addGroup(db, { id: 'approved', name: 'Synthetic group' });
  ingest(db, dirs, db.prepare("SELECT * FROM groups WHERE id='approved'").get(), {
    checkpoint: { tail: 'b' }, events: ['a','b'].map(sourceId => ({
      groupId: 'approved', sourceId, source: 'mock', accountId: 'synthetic',
      kind: 'mixed', text: sourceId==='a' ? 'Nội dung tổng hợp' : 'Xin báo giá N25, Cơ sở Hoa Mẫu', attachments: [{
        kind: 'image', mime: 'image/png',
        bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSx8AAAAASUVORK5CYII=', 'base64'),
      }],
    })),
  });
  const launch = async (path, extra = []) => {
    const client = new Client({ name: 'DIMO test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(project,'src','cli.mjs'),'mcp','--data-dir',path, ...extra], stderr: 'pipe',
    });
    await client.connect(transport);
    return client;
  };
  const parse = response => JSON.parse(response.content[0].text);
  let client;
  try {
    client = await launch(root);
    assert.equal(client.getServerVersion().name, 'dimo-zalo');
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    assert.equal(tools.length, 32);
    for (const name of ['get_unprocessed_mail_files', 'read_mail_file', 'get_mail_file_image', 'complete_mail_file', 'save_rate_sheet',
      'get_rate_sheets', 'find_hotels_without_maps', 'save_property_location']) assert.ok(tools.includes(name), name);
    const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    assert.equal(parse(await call('get_system_status')).source, 'mock');
    const first = parse(await call('get_messages', { limit: 1 }));
    assert.equal(first.rows.length, 1);
    assert.equal(parse(await call('get_messages', { after: first.next_after })).rows.length, 1);
    assert.equal(parse(await call('get_messages', { groupId: 'outside' })).rows.length, 0);
    assert.equal(parse(await call('get_message_revision', { messageId: 1, revision: 1 })).body, 'Nội dung tổng hợp');
    assert.equal(parse(await call('search_messages', { term: "' OR 1=1 --" })).rows.length, 0);
    assert.equal(parse(await call('get_message_attachments', { messageId: 1, path: '../cookies' })).error, 'INVALID_ARGUMENTS');
    const image = await call('get_attachment_image', { attachmentId: 1 });
    assert.equal(image.content[0].type, 'image');
    const batch = parse(await call('get_unprocessed_messages'));
    assert.deepEqual(batch.reference_groups, ['approved']);
    assert.equal(batch.rate_source_hints[0].messageId,2);
    assert.equal(batch.rate_source_hints[0].sources[0].matchedTabs[0].gid,152);
    // Offers are kept only word for word: the submission has no structured promotions, not even as an option.
    const submit = (await client.listTools()).tools.find(tool => tool.name === 'submit_promotions');
    assert.deepEqual(Object.keys(submit.inputSchema.properties).sort(), ['batch_id', 'offer_posts', 'results']);
    const results = batch.messages.map(item => ({ message_id: item.id, disposition: 'relevant' }));
    assert.equal(parse(await call('submit_promotions', { batch_id: batch.id, results, promotions: [{
      fields: { property: 'Cơ sở Hoa Mẫu', title: 'Ưu đãi mẫu' }, sources: [{ message_id: 2, excerpt: 'Cơ sở Hoa Mẫu' }] }] })).error, 'INVALID_ARGUMENTS');
    assert.equal(parse(await call('submit_promotions', { batch_id: batch.id, results })).error, 'RELEVANT_RESULT_REQUIRES_EVIDENCE');
    const experience = { groupId:'approved', category:'reservation', title:'Đặt đoàn', source:'Nhóm mẫu',
      sourceDate:'2026-11-27', context:'Khách sạn mẫu', lesson:'Xác nhận số phòng giữ được', checkAgain:'Ngày ở và thời hạn giữ phòng' };
    const note = parse(await call('save_experience',experience));
    assert.equal(parse(await call('save_experience',experience)).id,note.id);
    const supplier = { groupId:'approved', sourceDate:'2026-11-27',
      classifications:[{source:{messageId:1},categories:['room_rate_sheet','room_policy']}],
      rateSheets:[{property:'Khách sạn mẫu',source:{messageId:1},currency:'VND',unit:null,
        seasons:[{name:'low',from:'2027-01-01',through:'2027-12-31'}],rates:[{room:'Deluxe',prices:{low:930000}}]}],
      policies:[{property:'Khách sạn mẫu',source:{messageId:1},category:'inclusions',detail:'Gồm VAT'}] };
    assert.equal(parse(await call('save_supplier_update',{...supplier,groupId:'outside'})).error,'SUPPLIER_SOURCE_SCOPE_MISMATCH');
    assert.equal(parse(await call('save_supplier_update',supplier)).rateSheets,1);
    assert.equal(parse(await call('save_supplier_update',supplier)).rateSheets,1);
    const facts = parse(await call('save_property_facts', {
      groupId: 'approved', name: 'Cơ sở Hoa Mẫu', province_city: 'Phú Quốc', star_rating: 5,
      sources: [{ message_id: 2, fields: ['name'], excerpt: 'Cơ sở Hoa Mẫu' }],
    }));
    assert.equal(facts.star_rating, 5);
    assert.equal(facts.property_key, 'co-so-hoa-mau--phu-quoc');
    assert.equal(parse(await call('save_property_facts', {
      groupId: 'outside', name: 'Cơ sở Hoa Mẫu', sources: [{ message_id: 2, excerpt: 'Cơ sở Hoa Mẫu' }],
    })).error, 'EVIDENCE_SCOPE_MISMATCH');
    const reference = parse(await call('get_processing_reference',{groupId:'approved',term:'dat doan'}));
    assert.equal(reference.experiences.length,1);
    assert.equal(reference.rateSheets[0].rates[0].prices.low,930000);
    assert.equal(reference.policies.length,1);
    assert.equal(reference.classifications.length,1);
    assert.equal(parse(await call('get_promotions')).rows.length,0);
    const registered=parse(await call('find_rate_sources',{groupId:'approved',term:'N25, Co so Hoa Mau'}));
    assert.equal(registered.rows[0].matchedTabs[0].gid,152);
    assert.deepEqual(parse(await call('find_rate_sources',{groupId:'approved',term:'N250'})).rows,[]);
    const price={room:'Superior',from:'2026-11-27',through:'2026-11-27',unit:'room_night',currency:'VND',
      price:700000,occupancy:2,conditions:'VAT và ăn sáng'};
    const comparison={groupId:'approved',messageId:1,property:'Cơ sở Hoa Mẫu',provider:'Nguồn Zalo',received:price,
      baseline:{...price,price:790000},spreadsheetId,tabId:152,tabName:'Cơ sở Hoa Mẫu',range:'G12',readAt:new Date().toISOString()};
    assert.equal(parse(await call('save_rate_comparison',{...comparison,readAt:'2020-01-01T00:00:00Z'})).error,'RATE_SOURCE_REFRESH_REQUIRED');
    assert.equal(parse(await call('save_rate_comparison',{...comparison,baseline:{...comparison.baseline,conditions:null}})).outcome,'incomparable');
    assert.equal(parse(await call('save_rate_comparison',comparison)).difference,-90000);
    assert.equal(rateDashboard(dirs,'Co so Hoa Mau').comparisons.length,1);
    await client.close();
    client = await launch(root);
    assert.equal(parse(await call('get_unprocessed_messages')).id, batch.id);
    await client.close();
    const live = paths('live', join(root, 'live'));
    const real = openStore(live);
    setSetting(real, 'account_id', 'synthetic-account-gate-test');
    addGroup(real, { id: 'approval-needed', name: 'Synthetic ACL test', openApproved: true });
    addGroup(real, { id: 'locally-approved', name: 'Synthetic approved group', openApproved: true });
    setSetting(real, 'ai_groups', ['locally-approved']);
    real.close();
    client = await launch(live.root, ['--live']);
    assert.equal(parse(await call('get_messages')).error, 'PARTNER_AI_APPROVAL_REQUIRED');
    assert.equal(parse(await call('get_processing_reference',{groupId:'approval-needed'})).error,'PARTNER_AI_APPROVAL_REQUIRED');
    assert.equal(parse(await call('find_rate_sources',{groupId:'approval-needed',term:'N25'})).error,'PARTNER_AI_APPROVAL_REQUIRED');
    assert.deepEqual(parse(await call('get_processing_reference',{groupId:'locally-approved'})).experiences,[]);
    const configured=openStore(live);
    try {
      setSetting(configured,'ai_approve_tracked',true);
      addGroup(configured,{id:'future-approved',name:'Nhóm thêm sau',openApproved:true});
      assert.deepEqual(parse(await call('get_messages')).rows,[]);
      assert.deepEqual(parse(await call('get_processing_reference',{groupId:'future-approved'})).experiences,[]);
      setSetting(configured,'ai_denied_groups',['future-approved']);
      assert.equal(parse(await call('get_processing_reference',{groupId:'future-approved'})).error,'PARTNER_AI_APPROVAL_REQUIRED');
      assert.equal(parse(await call('get_messages')).error,'PARTNER_AI_APPROVAL_REQUIRED');
    } finally { configured.close(); }
  } finally {
    await client?.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
