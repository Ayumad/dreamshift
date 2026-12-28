import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import type { InMsg } from './channels.ts';
import { LOCAL_CTX } from './ctx.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-imessage-'));
process.env.TASKDESK_DATA = path.join(root, 'data');
const { createIMessage, IMESSAGE_SEND_MAX, openMessages, runMessages } = await import('./imessage.ts');
const { channelDir, chatSummary } = await import('./channels.ts');
const { addChannelApi, register } = await import('./routes/channels.ts');
const { Router } = await import('./routes/router.ts');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const ADA = '+1 555 0100'.replaceAll(' ', '');
const BO = 'bo@example.com';
type Options = Parameters<typeof createIMessage>[0];
type Command = Parameters<Options['command']>[0];

function fixture(o: Partial<Options> = {}) {
  fs.rmSync(channelDir('imessage', null), { recursive: true, force: true });
  const dir = fs.mkdtempSync(path.join(root, 'fixture-'));
  const attachments = path.join(dir, 'Attachments');
  fs.mkdirSync(attachments);
  const file = path.join(dir, 'chat.db');
  const received: InMsg[] = [];
  const sent: Command[] = [];
  const assetContents: string[] = [];
  const state = { openError: '', commandCode: 0, opens: 0 };
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE message (guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, handle_id INTEGER,
      is_from_me INTEGER, service TEXT, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
    CREATE TABLE handle (id TEXT);
    CREATE TABLE chat (guid TEXT, style INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE attachment (filename TEXT);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO handle VALUES ('${ADA}'), ('${BO}');
    INSERT INTO chat VALUES ('iMessage;-;${ADA}', 45), ('iMessage;-;${BO}', 45), ('iMessage;+;group', 43), ('SMS;-;${ADA}', 45),
      ('iMessage;-;${ADA}', 43), ('iMessage;+;${ADA}', 45),
      ('any;-;Bo@Example.com', 45), ('IMESSAGE;-;BO@EXAMPLE.COM', 45), ('any;+;${BO}', 45), ('any;-;${BO}', 43);
  `);
  db.close();

  function add({
    text = 'hello', guid = crypto.randomUUID(), sender = 1, chat = sender, own = 0, service = 'iMessage',
    body = null, files = [], reaction = 0, at = Date.now() + 1,
  }: { text?: string | null; guid?: string; sender?: number; chat?: number; own?: number; service?: string; body?: Buffer | null; files?: string[]; reaction?: number; at?: number } = {}) {
    const db = new DatabaseSync(file);
    try {
      const row = db.prepare('INSERT INTO message(guid, text, attributedBody, date, handle_id, is_from_me, service, associated_message_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(guid, text, body, BigInt(at - 978307200000) * 1_000_000n, sender, own, service, reaction).lastInsertRowid;
      db.prepare('INSERT INTO chat_message_join VALUES (?, ?)').run(chat, row);
      for (const f of files) {
        const id = db.prepare('INSERT INTO attachment VALUES (?)').run(f).lastInsertRowid;
        db.prepare('INSERT INTO message_attachment_join VALUES (?, ?)').run(row, id);
      }
    } finally { db.close(); }
  }
  const options: Options = {
    platform: 'darwin', autoPoll: false, attachments, disabled: () => false, shared: () => false,
    open() {
      state.opens++;
      if (state.openError) throw Object.assign(new Error(state.openError), { code: state.openError });
      return openMessages(file);
    },
    async command(command) {
      sent.push(command);
      if ('file' in command) assetContents.push(fs.readFileSync(command.file, 'utf8'));
      return state.commandCode;
    },
    async receive(person, channel, message) {
      assert.equal(person, null);
      assert.equal(channel, 'imessage');
      received.push(message);
    },
    localFile: (_person, name) => name.endsWith('/allowed.png') ? Buffer.from('outbound image') : null,
    ...o,
  };
  return { ...createIMessage(options), add, state, options, sent, received, attachments, dir, file, assetContents };
}

test('osascript checks the installed Messages app without prompting or sending', { skip: process.platform !== 'darwin' }, async () => {
  const running = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import('AppKit');
    var id = $.NSBundle.bundleWithPath('/System/Applications/Messages.app').bundleIdentifier;
    $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count;
  `], { encoding: 'utf8' });
  const code = await runMessages({ prompt: false });
  assert.ok([0, -1743, -1744].includes(code) || (Number(running) === 0 && code === -600), `Apple event status ${code}`);
});

test('status is passive and an explicit setup checks disk access before requesting Automation', async () => {
  const f = fixture();
  assert.equal(f.api.status(null).state, 'off');
  await f.start();
  await f.poll();
  assert.equal(f.state.opens, 0);
  assert.deepEqual(f.sent, []);
  f.state.openError = 'EPERM';
  const disk = await f.api.setup(null);
  assert.equal(disk.state, 'error');
  assert.match(disk.error!, /Full Disk Access/);
  assert.deepEqual(f.sent, []);

  f.state.openError = '';
  f.state.commandCode = -1743;
  const automation = await f.api.setup(null);
  assert.equal(automation.state, 'error');
  assert.equal(automation.enabled, false);
  assert.match(automation.error!, /Automation/);
  assert.deepEqual(f.sent, [{ prompt: true }]);

  f.state.commandCode = 0;
  assert.equal((await f.api.setup(null)).state, 'connected');
  const restarted = createIMessage(f.options);
  f.state.commandCode = -1744;
  await restarted.start();
  assert.deepEqual(f.sent.at(-1), { prompt: false });
  assert.equal(restarted.api.status(null).enabled, true);
  assert.equal(restarted.api.status(null).state, 'error');
});

test('concurrent setup shares one prompt and a failed process launch on restart leaves a visible error', async () => {
  const f = fixture();
  const results = await Promise.all([f.api.setup(null), f.api.setup(null)]);
  assert.deepEqual(results.map((s) => s.state), ['connected', 'connected']);
  assert.deepEqual(f.sent, [{ prompt: true }]);
  const restarted = createIMessage({ ...f.options, command: async () => { throw new Error('spawn failed'); } });
  await restarted.start();
  assert.equal(restarted.api.status(null).state, 'error');
});

test('an OS denial opening chat.db reports Full Disk Access before Automation', async (t) => {
  const f = fixture();
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === f.file && args[1] === 'r') throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    return open(...args);
  });
  const status = await f.api.setup(null);
  assert.equal(status.state, 'error');
  assert.match(status.error!, /grant Full Disk Access/);
  assert.deepEqual(f.sent, []);
});

test('a server that becomes shared during setup cannot ask for Automation', async () => {
  let shared = false;
  const f = fixture({ shared: () => shared });
  const setup = f.api.setup(null);
  shared = true;
  assert.equal((await setup).available, false);
  assert.deepEqual(f.sent, []);
});

test('Linux keeps a settings status and row; disabled and shared servers do not open Messages', async (t) => {
  const linux = fixture({ platform: 'linux' });
  assert.equal(linux.api.available(), false);
  for (const f of [linux, fixture({ disabled: () => true }), fixture({ shared: () => true })]) {
    await f.start();
    await assert.rejects(f.api.setup(null));
    assert.equal(f.state.opens, 0);
  }
  const original = (await import('./channels.ts')).channel('imessage')!;
  const { registerChannel } = await import('./channels.ts');
  registerChannel(linux.channel);
  t.after(() => registerChannel(original));
  assert.deepEqual(chatSummary(null).channels.find((c) => c.id === 'imessage'), {
    id: 'imessage', label: 'iMessage', linked: false, live: false, reason: linux.api.unavailableReason(),
  });

  const router = new Router();
  register(router);
  addChannelApi('imessage', linux.api);
  const server = http.createServer((req, res) => {
    const ctx = req.headers['x-test-agent'] ? { ...LOCAL_CTX, via: 't' } : LOCAL_CTX;
    void router.handle(ctx, req, res, new URL(req.url!, 'http://localhost'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/channels/imessage`;
  const result = await fetch(url);
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.available, false);
  assert.equal(body.reason, linux.api.unavailableReason());
  assert.equal((await fetch(url + '/setup', { method: 'POST' })).status, 404);
  const mac = fixture();
  addChannelApi('imessage', mac.api);
  const refused = await fetch(url + '/setup', { method: 'POST', headers: { 'x-test-agent': '1' }, body: '{}' });
  assert.equal(refused.status, 403);
  assert.equal(mac.state.opens, 0);
});

test('a fresh direct link code allows only its sender, is consumed once, and never reaches the assistant', async () => {
  const f = fixture();
  f.add({ text: 'from before setup' });
  await f.api.setup(null);
  const { code } = f.api.link(null);
  f.add({ text: code, chat: 3 });
  f.add({ text: code, own: 1 });
  f.add({ text: 'unsigned stranger' });
  await f.poll();
  assert.deepEqual(f.api.status(null).allow, []);
  assert.equal(f.received.length, 0);
  f.add({ text: code, at: Date.now() - 3000 });
  f.add({ text: code, sender: 2 });
  f.add({ text: '1' });
  await f.poll();
  assert.deepEqual(f.api.status(null).allow, [ADA]);
  assert.equal(f.api.status(null).linkPending, false);
  assert.deepEqual(f.received.map((m) => m.text), ['1']);
  assert.deepEqual(f.sent.map((m) => 'chat' in m && m.chat), [false, `iMessage;-;${ADA}`]);
  f.api.allow(null, []);
  f.add({ text: 'removed' });
  await f.poll();
  assert.equal(f.received.length, 1);
  assert.equal(f.channel.live(null), false);
  await assert.rejects(f.channel.send(null, { parts: ['after removal'], media: [] }));
});

test('an allowlist edit or a permission failure retires the pending code', async () => {
  const f = fixture();
  await f.api.setup(null);
  const { code } = f.api.link(null);
  assert.equal(f.api.status(null).linkPending, true);
  assert.equal(f.api.status('other').available, false);
  assert.equal(f.api.status('other').linkPending, false);
  assert.equal(f.api.allow(null, [ADA]).linkPending, false);
  f.add({ sender: 2, text: code });
  await f.poll();
  assert.deepEqual(f.api.status(null).allow, [ADA]);
  f.api.link(null);
  f.state.openError = 'EPERM';
  await f.poll();
  assert.equal(f.api.status(null).linkPending, false);
});

test('a second device can replace a pending link without exposing its code in status', async (t) => {
  const f = fixture();
  await f.api.setup(null);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const old = f.api.link(null);
  now += 1000;
  const next = f.api.link(null);
  const state = f.api.status(null);
  assert.equal('code' in state, false);
  assert.notEqual(state.until, old.until);
  assert.equal(state.until, next.until);
  f.add({ text: old.code });
  await f.poll();
  assert.deepEqual(f.api.status(null).allow, []);
});

test('polling maps only allowed incoming direct iMessages and remembers GUIDs across restart', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, ['+1 555 0100']);
  f.add({ guid: 'first', text: 'hello 🍎' });
  f.add({ guid: 'first', text: 'duplicate' });
  f.add({ text: 'unapproved', sender: 2 });
  f.add({ text: 'own outgoing', own: 1 });
  for (const chat of [3, 4, 5, 6]) f.add({ text: 'not a direct iMessage', chat });
  f.add({ text: 'SMS', service: 'SMS' });
  f.add({ text: 'Tapback', reaction: 2000 });
  const body = Buffer.from('040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e67008484084e534f626a656374008592848484084e53537472696e67019484012b1653796e74686574696320f09f8d8e206d65737361676586840269490114928484840c4e5344696374696f6e6172790094840169008686', 'hex');
  f.add({ text: null, body });
  await f.poll();
  assert.deepEqual(f.received.map((m) => m.text), ['hello 🍎', 'Synthetic 🍎 message']);
  const restarted = createIMessage(f.options);
  await restarted.start();
  f.add({ guid: 'first', text: 'duplicate after restart' });
  await restarted.poll();
  assert.equal(f.received.length, 2);
});

test('manual approval tolerates clock skew only for new rows and keeps other senders queued across restart', async (t) => {
  const f = fixture();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  const at = now - 3000;
  f.add({ text: 'already allowed', at });
  f.add({ text: 'before approval', sender: 2, at });
  f.api.allow(null, [ADA, BO]);
  f.add({ text: 'after approval', sender: 2, at });
  f.add({ text: 'old synced message', sender: 2, at: at - 60_000 });
  const restarted = createIMessage(f.options);
  await restarted.start();
  await restarted.poll();
  assert.deepEqual(f.received.map((m) => m.text), ['already allowed', 'after approval']);
});

test('a failed approval snapshot cannot add a sender, and revocation never needs disk permission', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  f.state.openError = 'EPERM';
  assert.throws(() => f.api.allow(null, [ADA, BO]), /grant Full Disk Access/);
  assert.deepEqual(f.api.status(null).allow, [ADA]);
  const opens = f.state.opens;
  assert.deepEqual(f.api.allow(null, []).allow, []);
  assert.equal(f.state.opens, opens);
  await f.poll();
  assert.equal(f.api.status(null).state, 'error');
  f.api.allow(null, [BO]);
  assert.equal(f.state.opens, opens + 1);
});

test('direct chat GUIDs match the handle case-insensitively and are used verbatim for replies', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA, BO]);
  f.add({ chat: 7, text: 'wrong sender' });
  f.add({ sender: 2, chat: 7, service: 'SMS' });
  f.add({ sender: 2, chat: 9, text: 'group GUID' });
  f.add({ sender: 2, chat: 10, text: 'group style' });
  for (const [chat, guid] of [[7, 'any;-;Bo@Example.com'], [8, 'IMESSAGE;-;BO@EXAMPLE.COM']] as const) {
    f.add({ sender: 2, chat, text: guid });
    await f.poll();
    await f.channel.send(null, { parts: ['reply'], media: [] });
    assert.deepEqual(f.sent.at(-1), { chat: guid, text: 'reply' });
  }
  assert.deepEqual(f.received.map((m) => m.text), ['any;-;Bo@Example.com', 'IMESSAGE;-;BO@EXAMPLE.COM']);
});

test('empty or null text falls back to a mutable attributed string, rejecting invalid length tags', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  // NSArchiver.archivedData(withRootObject: NSMutableAttributedString(string: "Mutable 🍏 example"))
  const body = Buffer.from('040b73747265616d747970656481e803840140848484194e534d757461626c6541747472696275746564537472696e67008484124e5341747472696275746564537472696e67008484084e534f626a6563740085928484840f4e534d757461626c65537472696e67018484084e53537472696e67019584012b144d757461626c6520f09f8d8f206578616d706c6586840269490112928484840c4e5344696374696f6e6172790095840169008686', 'hex');
  f.add({ text: '', body });
  f.add({ text: null, body });
  f.add({ text: 'plain', body });
  const prefix = body.subarray(0, body.indexOf('Mutable 🍏 example') - 1);
  for (const tag of [0x93, 0xff]) f.add({ text: null, body: Buffer.concat([prefix, Buffer.from([tag]), Buffer.alloc(255, 65)]) });
  await f.poll();
  assert.deepEqual(f.received.map((m) => m.text), ['Mutable 🍏 example', 'Mutable 🍏 example', 'plain']);
});

test('a read-only reader sees committed WAL rows and requires setup after the database shrinks across restart', async (t) => {
  const f = fixture();
  const writer = new DatabaseSync(f.file);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL; BEGIN; SELECT * FROM message');
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  f.add();
  assert.ok(fs.statSync(f.file + '-wal').size > 0);
  const reader = f.options.open();
  try {
    assert.equal(reader.prepare('PRAGMA busy_timeout').get()?.timeout, 250);
    assert.throws(() => reader.exec('DELETE FROM message'), /readonly/);
  }
  finally { reader.close(); }
  await f.poll();
  assert.equal(f.received.length, 1);
  writer.exec('COMMIT; DELETE FROM message');
  const restarted = createIMessage(f.options);
  await restarted.start();
  assert.equal(restarted.api.status(null).state, 'error');
  assert.equal(restarted.channel.live(null), false);
  assert.equal((await restarted.api.setup(null)).state, 'connected');
  assert.equal(restarted.channel.live(null), false);
});

test('a missing attachment row and a redirected Attachments folder are reported as lost', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  f.add({ files: ['missing'] });
  const db = new DatabaseSync(f.file);
  db.exec('DELETE FROM attachment');
  db.close();
  await f.poll();
  fs.rmdirSync(f.attachments);
  fs.symlinkSync(f.dir, f.attachments, 'dir');
  fs.writeFileSync(path.join(f.dir, 'other.jpg'), 'private');
  f.add({ files: [path.join(f.attachments, 'other.jpg')] });
  await f.poll();
  assert.deepEqual(f.received.map((m) => [m.files, m.lostFile]), [[[], true], [[], true]]);
});

test('only permitted attachments are copied; sends use staged media and the incoming direct chat', async () => {
  const f = fixture();
  const photo = path.join(f.attachments, 'photo.jpg');
  const unrelated = path.join(f.dir, 'other.jpg');
  fs.writeFileSync(photo, 'photo');
  fs.writeFileSync(unrelated, 'unrelated');
  const link = path.join(f.attachments, 'link.jpg');
  fs.symlinkSync(unrelated, link);
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  await assert.rejects(f.channel.send(null, { parts: ['first contact'], media: [] }), /incoming message/);
  f.add({ text: '\uFFFC', files: [photo, link, '/missing.jpg'] });
  await f.poll();
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0].text, '');
  assert.equal(f.received[0].lostFile, true);
  assert.deepEqual(f.received[0].files?.map((file) => fs.readFileSync(file, 'utf8')), ['photo']);
  await f.channel.send(null, { parts: ['reply'], media: ['/allowed.png', '/refused.png'] });
  assert.deepEqual(f.sent[1], { chat: `iMessage;-;${ADA}`, text: 'reply' });
  assert.deepEqual(f.assetContents, ['outbound image']);
  const staged = f.sent[2];
  assert.ok('file' in staged && !fs.existsSync(staged.file));
  f.state.commandCode = -1743;
  await assert.rejects(f.channel.send(null, { parts: ['reply after permission was revoked'], media: [] }), /Automation/);
  assert.equal(f.api.status(null).state, 'error');
  assert.equal(f.channel.live(null), false);
});

test('the outbound cap covers whole batches, persists across restart, and is per conversation', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA, BO]);
  f.add();
  await f.poll();
  const batch = { parts: Array.from({ length: IMESSAGE_SEND_MAX }, () => 'part'), media: [] };
  await f.channel.send(null, batch);
  await assert.rejects(f.channel.send(null, { parts: ['one more'], media: [] }), /send limit/);
  const restarted = createIMessage(f.options);
  await restarted.start();
  await assert.rejects(restarted.channel.send(null, { parts: ['still capped'], media: [] }), /send limit/);
  f.add({ sender: 2 });
  await restarted.poll();
  await restarted.channel.send(null, { parts: ['different conversation'], media: [] });
  assert.deepEqual(f.sent.at(-1), { chat: `iMessage;-;${BO}`, text: 'different conversation' });
});

test('revoking access during a batch stops the remaining parts and fails the send', async () => {
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  f.add();
  await f.poll();
  const batch = f.channel.send(null, { parts: ['one', 'two'], media: [] });
  f.api.allow(null, []);
  await assert.rejects(batch);
  assert.deepEqual(f.sent.slice(1), [{ chat: `iMessage;-;${ADA}`, text: 'one' }]);
});

test('the rolling limit reserves concurrent parts and counts each at its own send time', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  await f.api.setup(null);
  f.api.allow(null, [ADA]);
  f.add();
  await f.poll();
  const batch = { parts: Array(IMESSAGE_SEND_MAX).fill('part'), media: [] };
  const sending = f.channel.send(null, batch);
  const concurrent = f.channel.send(null, { parts: ['extra'], media: [] });
  now += 1000;
  await assert.rejects(concurrent, /send limit/);
  await sending;
  now += 10 * 60_000 - 500; // Only the first part has left the window.
  await assert.rejects(f.channel.send(null, batch), /send limit/);
  await f.channel.send(null, { parts: ['one'], media: ['/refused.png'] });
});
