import { Transform } from 'node:stream';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { identifier, messageKind, systemStatus } from './collector.mjs';
import { attachmentsFor, groups, loadAttachment, messageContext, messageRevision, messages, readGaps } from './database.mjs';
import { batchId, bounds, canSeeImages, claimBatch, completeBatch, dateSchema, ensureAiAllowed, idSchema,
  promotionHistory, promotionStatus, queryPromotions, submissionSchema, submitBatch } from './extraction.mjs';
import { buildReport } from './reporting.mjs';
import { runOcr } from './ocr.mjs';
import { readAttachmentDocument } from './documents.mjs';
import { experienceCategory, experienceInput, listExperiences, saveExperience } from './experiences.mjs';
import { listSupplierUpdates, saveSupplierUpdate, supplierUpdate } from './supplier-updates.mjs';
import { indexRateSource, matchRateSources, publishRateCatalog, rateComparison, rateSourceIndex, rateSources, saveRateComparison, sheetUrl } from './rate-sources.mjs';
import { propertyFactsInput, savePropertyFacts } from './properties.mjs';
import { claimMailFiles, completeMailFile, completeMailFileInput, ensureMailAiAllowed, listRateSheets, mailAiAllowed, mailFileImage,
  mailPendingCount, rateSheetInput, readMailFile, saveRateSheet } from './rate-sheets.mjs';
import { propertiesWithoutMaps, propertyLocationInput, savePropertyLocation } from './property-maps.mjs';
import { aiAllowed } from './extraction.mjs';
import { fold, json } from './runtime.mjs';

const maxFrame = 256 * 1024;
const maxOutput = 196 * 1024;
const string = z.string().trim().min(1).max(250);
// The analysis runner names its engine for this MCP process (for example `gemini`). That name wins over any value
// the model passes, so the extractor recorded on each batch always matches the engine that ran it.
const runnerExtractor = () => /^[a-z][a-z0-9-]{0,39}$/.test(process.env.DIMO_EXTRACTOR ?? '') ? process.env.DIMO_EXTRACTOR : null;
// The runner also says which queue this process works on: the normal backlog, or messages waiting for an image reader.
const runnerQueue = () => process.env.DIMO_QUEUE === 'image' ? 'image' : 'pending';
// An MCP client started without a runner (for example Codex opened by hand) keeps the previous behaviour: it can see images.
// DIMO's decision of 2026-12-11: partner offers are kept and published only word for word (offer_posts). The structured
// `promotions` of a submission are switched off here, at the only door the analysis has; older records stay readable.
const batchSubmission = submissionSchema.omit({ promotions: true });
const engine = () => runnerExtractor() ?? 'codex';
const range = {
  from: dateSchema.optional(),
  through: dateSchema.optional(),
  groupId: identifier.optional(),
};
const pagination = {
  after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(24).default(12),
};
const messageFilters = { ...range, kind: messageKind.optional(), ...pagination };
const toolError = /^[A-Z][A-Z0-9_]{2,70}$/;
const readOnly = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Email files are partner data approved apart from Zalo groups; rate sheets and hotel places follow their source.
const mailTools = new Set(['get_unprocessed_mail_files','read_mail_file','get_mail_file_image','complete_mail_file']);
const sharedTools = new Set(['get_rate_sheets','find_hotels_without_maps','save_property_location']);
const groupReferenceTools = new Set(['get_processing_reference','save_supplier_update','save_experience','save_property_facts','find_rate_sources','index_rate_source','save_rate_comparison']);

function page(rows, limit, cursor = 'id') {
  const result = [];
  let bytes = 0;
  for (const item of rows) {
    bytes += Buffer.byteLength(json(item));
    if (result.length === limit || (result.length && bytes > maxOutput - 1024)) break;
    result.push(item);
  }
  return { rows: result, next_after: rows.length > result.length ? result.at(-1)[cursor] : null };
}

function attachmentImage(db, dirs, id) {
  const { row, bytes } = loadAttachment(db, dirs, id);
  const signatures = {
    'image/png': bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    'image/jpeg': bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
    'image/gif': /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii')),
    'image/webp': bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP',
  };
  if (row.kind !== 'image' || !Object.hasOwn(signatures, row.mime) || !signatures[row.mime] ||
      bytes.length > 2 * 1024 * 1024) throw new Error('ATTACHMENT_IMAGE_NOT_SUPPORTED');
  return { content: [{ type: 'image', mimeType: row.mime, data: bytes.toString('base64') }] };
}

function definitions(db, dirs) {
  let recognizing = false;
  const call = (description, schema, handler, annotations = readOnly) => ({ description, schema, handler, annotations });
  const list = (args, extra) => page(messages(db, { ...args, ...bounds(args.from, args.through), ...extra, limit: args.limit + 1 }), args.limit);
  return new Map(Object.entries({
    get_system_status: call('Read local collector and database health without message contents, and which engine and queue this session runs.',
      z.strictObject({}), () => ({ ...systemStatus(db),
        runner: { engine: engine(), queue: runnerQueue(), can_read_images: canSeeImages(engine()) },
        mail_files: { ai_allowed: mailAiAllowed(db), pending: mailPendingCount(db) } })),
    get_unprocessed_mail_files: call('Lease up to 3 partner email files (rate sheets in PDF, Word, Excel or pictures) waiting for analysis, with the email sender, subject and body. Read each with read_mail_file, save its rates with save_rate_sheet, then close it with complete_mail_file.',
      z.strictObject({ limit: z.number().int().min(1).max(3).default(3) }),
      args => claimMailFiles(db, { limit: args.limit, engine: engine() }), write),
    read_mail_file: call('Read the text of one leased email file, 12000 characters per call (pass next_offset to continue). Pictures are transcribed by local OCR; the text becomes quotable evidence for save_rate_sheet.',
      z.strictObject({ mailFileId: idSchema, offset: z.number().int().min(0).max(10_000_000).default(0) }),
      args => readMailFile(db, dirs, args.mailFileId, { offset: args.offset }), write),
    get_mail_file_image: call('Read one PNG or JPEG email file as MCP image content up to 2 MiB. Engines that cannot see images get IMAGE_REQUIRES_VISION_ENGINE.',
      z.strictObject({ mailFileId: idSchema }), args => {
        if (!canSeeImages(engine())) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
        return mailFileImage(db, dirs, args.mailFileId);
      }),
    complete_mail_file: call('Close one leased email file: rate_sheet after save_rate_sheet succeeded, or promotion, policy_only, irrelevant or needs_review with a short Vietnamese reason.',
      completeMailFileInput, args => completeMailFile(db, args, { engine: engine() }), write),
    save_rate_sheet: call('Save one TA, contract or net room-rate table from a partner file or Zalo text (messageId only). One row per price with verbatim excerpt. Keep shared conditions on the sheet and only exceptions on each line. Use one self-contained fee or cancellation rule per line of text, with scope and unit. No OCR or review notes in Sale fields. Check condition_review (line null = whole sheet) for separated notes and unresolved fees. Unproven or conflicting rates need review. Never save a promotion here.',
      rateSheetInput, args => saveRateSheet(db, args, { vision: canSeeImages(engine()), engine: engine() }), write),
    get_rate_sheets: call('Read saved rate sheets of one hotel profile (rows, sources, review issues) to avoid duplicates and compare with a new file.',
      z.strictObject({ propertyId: idSchema, limit: z.number().int().min(1).max(10).default(5) }),
      args => listRateSheets(db, { propertyId: args.propertyId, limit: args.limit })),
    find_hotels_without_maps: call('List hotel profiles that have no checked Google Maps place yet.',
      z.strictObject({ limit: z.number().int().min(1).max(10).default(5) }), args => ({ rows: propertiesWithoutMaps(db, args) })),
    save_property_location: call('Save the Google Maps place of one hotel profile after a web search: the direct place link plus the official website, names and addresses compared. Use status ambiguous or not_found with google_maps_url null when branches share the name or proof is missing.',
      propertyLocationInput, args => savePropertyLocation(db, args, { engine: engine() }), write),
    list_monitored_groups: call('List active groups and collection status, filtered by stable group ID cursor.',
      z.strictObject({ after: identifier.optional(), limit: pagination.limit }), args => {
      const rows = groups(db, true).filter(item => !args.after || item.id > args.after)
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return page(rows, args.limit);
    }),
    get_messages: call('Read active-group messages by ID cursor, message type, group or Vietnam calendar dates.',
      z.strictObject(messageFilters), args => list(args)),
    get_unprocessed_messages: call('Lease the pending batch or resume the current lease. If staged, complete it. Pending includes prior days.',
      z.strictObject({ limit: z.number().int().min(1).max(8).default(8), extractor: string.default('codex') }),
      args => {
        const batch = claimBatch(db, { ...args, extractor: runnerExtractor() ?? args.extractor, queue: runnerQueue() });
        const sources=rateSources(dirs);
        const hints=batch.messages.flatMap(message=>{
          const matches=matchRateSources(sources,[message.group_name,message.body].filter(Boolean).join(' ')).slice(0,8);
          return matches.length ? [{messageId:message.id,sources:matches.map(item=>({provider:item.provider,
            spreadsheetId:item.spreadsheetId,matchedTabs:item.matchedTabs}))}] : [];
        });
        return { ...batch, reference_groups:[...new Set(batch.messages.map(message=>message.group_id))],rate_source_hints:hints };
      }, write),
    find_rate_sources: call('Resolve an approved group, supplier or property to registered Google Sheets. Read the live branch tab before comparing prices.',
      z.strictObject({groupId:identifier,term:string.optional()}), ({groupId,term}) => {
        const name=db.prepare('SELECT name FROM groups WHERE id=?').get(groupId)?.name ?? '';
        return { rows:rateSources(dirs,[name,term].filter(Boolean).join(' ')).map(item=>
          ({...item,url:sheetUrl(item.spreadsheetId,item.startTab)})) };
      }),
    save_rate_comparison: call('Save a received quote versus a freshly read registered Sheet price. Returns cheaper side only when terms match.',
      rateComparison,args=>saveRateComparison(db,dirs,args),write),
    index_rate_source: call('Refresh a registered workbook tab index after reading official Google Sheets metadata.',
      rateSourceIndex,args=>indexRateSource(dirs,args),write),
    get_processing_reference: call('Read before classifying: get advisory experience, contract rates and room policies for one approved group.',
      z.strictObject({ groupId:identifier, category:experienceCategory.optional(), term:string.optional(),
        limit:z.number().int().min(1).max(12).default(6) }), ({groupId,category,term,limit}) => {
        const updates = listSupplierUpdates(dirs,groupId,limit);
        const latest = (rows, key) => [...new Map(rows.slice().reverse().map(row=>[key(row),row])).values()].reverse();
        return {
          guidance:'Kinh nghiệm chỉ để tham khảo theo bối cảnh. Tin hoặc tài liệu áp dụng mới nhất quyết định giá và điều kiện.',
          experiences:listExperiences(dirs,{groupId,category,term}).slice(0,limit),
          rateSheets:latest(updates.flatMap(update=>update.rateSheets.map(row=>({...row,sourceDate:update.sourceDate}))), row=>fold(row.property)),
          policies:latest(updates.flatMap(update=>update.policies.map(row=>({...row,sourceDate:update.sourceDate}))),
            row=>JSON.stringify([fold(row.property),row.category])),
          classifications:updates.flatMap(update=>update.classifications.map(row=>({...row,sourceDate:update.sourceDate}))),
        };
      }),
    save_supplier_update: call('Save the classification and policies of a supplier source in separate backend records. Room rates kept here do not reach DIMO: save them with save_rate_sheet. Do not register them as promotions.',
      supplierUpdate, args=>{
        const result=saveSupplierUpdate(db,dirs,args);
        if (result.rateSheets && dirs.mode==='live') publishRateCatalog(dirs);
        return result;
      }, write),
    save_experience: call('Save one contextual advisory lesson for an approved group. Keep actual prices and policies in supplier updates.',
      experienceInput, args=>saveExperience(dirs,args), write),
    save_property_facts: call('Save evidenced hotel profile facts (star rating, province/city, address, phone, email, website) backed by quoted source excerpts from an active group.',
      propertyFactsInput, args => savePropertyFacts(db, args, { vision: canSeeImages(engine()) }), write),
    get_message_context: call('Read a message, its explicit reply target and nearby messages from its active group.',
      z.strictObject({ messageId: idSchema, radius: z.number().int().min(0).max(3).default(2) }),
      args => messageContext(db, args.messageId, args.radius)),
    get_message_revision: call('Read the source revision linked to promotion evidence from an active group.',
      z.strictObject({ messageId: idSchema, revision: idSchema }),
      args => messageRevision(db, args.messageId, args.revision)),
    get_message_attachments: call('Read attachment metadata and available local OCR for a message.',
      z.strictObject({ messageId: idSchema, revision: idSchema.optional(), ...pagination }), args => {
      const rows = attachmentsFor(db, args.messageId, args.revision).filter(item => item.id > (args.after ?? 0));
      return page(rows, args.limit);
    }),
    get_attachment_image: call('Read one validated PNG, JPEG, GIF or WebP as MCP image content up to 2 MiB. Engines that cannot see images get IMAGE_REQUIRES_VISION_ENGINE and report needs_image instead.',
      z.strictObject({ attachmentId: idSchema }), args => {
        if (!canSeeImages(engine())) throw new Error('IMAGE_REQUIRES_VISION_ENGINE');
        return attachmentImage(db, dirs, args.attachmentId);
      }),
    read_attachment_document: call('Read the text of one stored partner file (PDF, Excel, Word, PowerPoint, CSV), 12000 characters per call; pass next_offset to continue. The text becomes quotable evidence with attachment_id.',
      z.strictObject({ attachmentId: idSchema, offset: z.number().int().min(0).max(10_000_000).default(0) }),
      args => readAttachmentDocument(db, dirs, args.attachmentId, { offset: args.offset }), write),
    run_attachment_ocr: call('Transcribe one locally stored image using offline Vietnamese and English models.',
      z.strictObject({ attachmentId: idSchema }), async args => {
        if (recognizing) throw new Error('OCR_BUSY');
        recognizing = true;
        try { return await runOcr(db, dirs, args.attachmentId); }
        finally { recognizing = false; }
      }, write),
    search_messages: call('Search message body by case- and accent-insensitive literal text.',
      z.strictObject({ ...messageFilters, term: string }), args => list(args, { term: args.term })),
    get_promotions: call('Query the structured promotions stored before they were switched off, by group, property, location, status, currency or price. New offers are in offer_posts only.',
      z.strictObject({ ...pagination, groupId: identifier.optional(), id: idSchema.optional(),
        property: string.optional(), location: string.optional(),
        status: promotionStatus.optional(), includeExpired: z.boolean().optional(), archived: z.boolean().optional(),
        expiresFrom: dateSchema.optional(), expiresBy: dateSchema.optional(),
        maxPrice: z.number().int().nonnegative().max(1e12).optional(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      }), args => page(queryPromotions(db, { ...args, limit: args.limit + 1 }), args.limit)),
    get_promotion_history: call('Get immutable promotion versions and recent source evidence.',
      z.strictObject({ id: idSchema, beforeVersion: idSchema.optional(),
        limit: z.number().int().min(1).max(3).default(2) }),
      args => promotionHistory(db, args.id, args)),
    submit_promotions: call('Validate and stage the dispositions for every message in the leased batch and the verbatim offer posts in it. For every offer (not a TA, net or contract rate) list its post in offer_posts: the message ids that form it as the partner sent it, attachments to leave out, label and confidence. Never put text of your own there; the backend copies the messages word for word. Structured promotions are switched off.',
      batchSubmission, args => submitBatch(db, { ...args, promotions: [] }, { engine: runnerExtractor() }), write),
    complete_processing_batch: call('Atomically persist the staged offer posts and the processing state of every message.',
      z.strictObject({ batchId }), args => completeBatch(db, args.batchId, { engine: runnerExtractor() }), write),
    get_collection_gaps: call('Read periods that may have incomplete data.',
      z.strictObject({ ...range, ...pagination }), args => page(readGaps(db, {
        ...args, ...bounds(args.from, args.through), limit: args.limit + 1,
      }), args.limit)),
    generate_daily_report: call('Generate a Vietnam-local reporting window with counts, changes and collection gaps.',
      z.strictObject({ ...range, property: string.optional(), location: string.optional(),
        maxRows: z.number().int().min(1).max(5).default(2) }),
      args => buildReport(db, args)),
  }));
}

// Keep the SDK's stdio input buffer bounded before it parses JSON.
class BoundedInput extends Transform {
  frameBytes = 0;
  _transform(chunk, _encoding, done) {
    for (const byte of chunk) {
      if (byte === 10) this.frameBytes = 0;
      else if (++this.frameBytes > maxFrame) return done(new Error('MCP_FRAME_LIMIT'));
    }
    done(null, chunk);
  }
}

export async function serve(db, dirs) {
  const tools = definitions(db, dirs);
  const server = new Server({ name: 'dimo-zalo', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...tools.entries()].map(([name, tool]) => ({
      name, description: tool.description, annotations: tool.annotations,
      inputSchema: z.toJSONSchema(tool.schema, { io: 'input' }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const { name, arguments: args } = request.params;
      const entry = tools.get(name);
      if (!entry) throw new Error('UNKNOWN_TOOL');
      const input = entry.schema.safeParse(args ?? {});
      if (!input.success) throw new Error('INVALID_ARGUMENTS');
      if (mailTools.has(name) || (name === 'save_rate_sheet' && !input.data.groupId)) ensureMailAiAllowed(db);
      else if (sharedTools.has(name)) { if (!aiAllowed(db) && !mailAiAllowed(db)) throw new Error('PARTNER_AI_APPROVAL_REQUIRED'); }
      else if (name !== 'get_system_status') ensureAiAllowed(db, groupReferenceTools.has(name) || name === 'save_rate_sheet' ? input.data.groupId : undefined);
      const output = await entry.handler(input.data);
      if (name === 'get_attachment_image' || name === 'get_mail_file_image') return output;
      const text = json(output);
      if (Buffer.byteLength(text) > maxOutput) throw new Error('OUTPUT_LIMIT_USE_NARROWER_FILTER');
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      const code = toolError.test(error.message) ? error.message : 'INTERNAL_STORE_ERROR';
      return { content: [{ type: 'text', text: json({ error: code }) }], isError: true };
    }
  });
  const input = new BoundedInput();
  const transport = new StdioServerTransport(input, process.stdout);
  await server.connect(transport);
  return new Promise(resolve => {
    const end = async () => {
      process.stdin.unpipe(input);
      process.stdin.pause();
      await server.close();
      resolve();
    };
    input.once('error', end);
    input.once('end', end);
    process.stdin.pipe(input);
  });
}
