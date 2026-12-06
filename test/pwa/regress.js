// Regression tests for the PWA shim's packet handling (round-2 fuzz/diff findings).
// node test/pwa/regress.js
const { makeNode } = require('./harness');
const Y = require('./ygg');
const crypto = require('crypto');
const K = { ME: Y.keypair('ME'), A: Y.keypair('A'), B: Y.keypair('B'), S: Y.keypair('S') };
const G1 = '00112233aabbccdd';
const now = () => Math.floor(Date.now() / 1000);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
let fails = 0, passes = 0;
const ok = (c, name) => { if (c) passes++; else { fails++; console.log('FAIL', name); } };
function store(extra) {
  const t = now(), ME = K.ME.addr, A = K.A.addr, B = K.B.addr;
  return Object.assign({
    key: K.ME.priv, peers: ['wss://x.test/'], nick: 'me', nostrOn: false,
    contacts: { [A]: { addr: A, nick: 'alice', shared: true, hasprof: true } },
    messages: [{ id: 'm1', peer: A, from: A, text: 'hello', ts: t - 100, out: false }],
    groups: { [G1]: { id: G1, name: 'g1', members: [ME, A, B].sort(), owner: ME, v: 1, sv: 1, set: {} } },
    blocked: {},
  }, extra || {});
}
async function node(extra, opts) { const n = makeNode(Object.assign({ kp: K.ME, store: store(extra) }, opts || {})); await n.ready(); return n; }
const wait = ms => new Promise(r => setTimeout(r, ms));
const keep = setInterval(() => {}, 1000);
const postSig = (kp, gid, pid, ts, text) => Buffer.from(Y.signHex(kp, 'ygg-gpost1\n' + gid + '\n' + pid + '\n' + ts + '\n' + sha(Buffer.from(text))), 'hex').toString('base64').replace(/=+$/, '');

(async () => {
  const A = K.A.addr, S = K.S.addr, B = K.B.addr;
  { // 1. a packet that made a handler throw ended the wasm program (Invoke panics): nothing may escape onPacket
    const n = await node();
    for (const p of ['null', '[]', '1', '"x"', 'true', '{"t":"ghq","g":"__proto__"}', '{"t":"gi","g":"' + G1 + '","gm":{"length":1}}', '{"t":"prof","nick":{"toString":1}}', '{"t":"ttl","ttl":{"valueOf":{}}}', '{"t":"msg","id":{"toString":1},"text":"x"}'])
      ok(n.pkt(A, p) === null, 'no throw: ' + p);
    await n.settle(10);
    ok(!n.logged.length, 'nothing thrown inside: ' + JSON.stringify(n.logged.map(String)).slice(0, 300));
    n.pkt(A, { t: 'msg', id: 'after', text: 'still alive', ts: now() }); await wait(20); await n.settle(10);
    ok(n.st.messages.some(m => m.id === 'after'), 'node keeps working after hostile packets');
  }
  { // 2. "_checked" from the wire skipped the proof of work
    const n = await node({ powStrict: true });
    n.pkt(S, { t: 'msg', id: 'spam1', text: 'buy', ts: now(), _checked: true }); await wait(20); await n.settle(10);
    ok(!n.st.messages.some(m => m.id === 'spam1'), '_checked does not bypass PoW');
    ok(n.sent.some(x => x.peer === S && x.w.t === 'pow'), 'stranger is asked for PoW');
  }
  { // 3. "__proto__" in a file header became the prototype of the copied header (h.g, h._checked inherited)
    const n = await node();
    const body = Buffer.from('a long text'), id = 'lt1';
    n.pkt(A, '{"__proto__":{"g":"' + G1 + '","_checked":true},"t":"fh","id":"' + id + '","mime":"text/plain","size":' + body.length + ',"n":1,"sha":"' + sha(body) + '","ts":' + now() + '}');
    n.pkt(A, { t: 'fc', id, i: 0, d: body.toString('base64') }); await wait(50); await n.settle(20);
    const m = n.st.messages.find(x => x.id === id);
    ok(m && m.peer === A, '__proto__ in fh ignored: long text stays 1:1');
    ok(n.run('({}).g') === undefined && ({}).g === undefined, 'no prototype pollution');
  }
  { // 4. wrong field types drop the packet like Go's json.Unmarshal
    const n = await node();
    n.pkt(A, { t: 'msg', id: 'wt1', text: 'x', ts: '12' }); n.pkt(A, { t: 'msg', id: 'wt2', text: ['x'] }); n.pkt(A, { t: 'msg', id: 'wt3', text: 'x', ttl: 1.5 });
    n.pkt(A, { t: 'msg', id: 'wt4', text: 'ok', ts: 2 ** 60 }); // Go int64 takes it
    n.pkt(A, { t: 'msg', id: 'wt5', text: 'x', ttl: 2 ** 32 + 300 }); // an int field past int32 (|0 made it 300)
    await wait(20); await n.settle(10);
    ok(!n.st.messages.some(m => /^wt[1235]$/.test(m.id)), 'wrong types / int32 overflow dropped');
    ok(n.st.messages.some(m => m.id === 'wt4'), 'big int64 ts accepted (clamped)');
  }
  { // 5. out-of-range ttl is ignored (was clamped: 99999999 -> 4 weeks, -5 -> off)
    const n = await node();
    n.st.contacts[A].ttl = 300;
    n.pkt(A, { t: 'ttl', ttl: 99999999 }); n.pkt(A, { t: 'ttl', ttl: -5 }); await n.settle(5);
    ok(n.st.contacts[A].ttl === 300, 'ttl out of range ignored, got ' + n.st.contacts[A].ttl);
    n.pkt(A, { t: 'ttl', ttl: 3600 }); await n.settle(5);
    ok(n.st.contacts[A].ttl === 3600, 'valid ttl applied');
  }
  { // 6. an upper-case key is learned (Go decodes hex in any case)
    const n = await node();
    n.pkt(A, { t: 'hiack', pk: K.A.pk.toUpperCase() }); await n.settle(5);
    ok(n.st.contacts[A].pk === K.A.pk, 'upper-case pk learned');
    n.pkt(A, { t: 'hiack', pk: K.S.pk }); await n.settle(5);
    ok(n.st.contacts[A].pk === K.A.pk, 'wrong pk refused');
  }
  { // 7. a signed post whose time was clamped keeps no signature (relaying it made others drop it as forged)
    const n = await node();
    const ts = now() + 5000, sg = postSig(K.A, G1, 'fut1', ts, 'hello');
    n.pkt(A, { t: 'msg', id: 'fut1g1', g: G1, text: 'hello', ts, sg, pk: K.A.pk }); await wait(20); await n.settle(10);
    const m = n.st.messages.find(x => x.peer === 'g:' + G1 && x.id === 'fut1');
    ok(m && !m.sg, 'clamped post stored without sg');
    ok(n.st.groups[G1].keys && n.st.groups[G1].keys[A] === K.A.pk, 'sender still known as a signer');
    const ts2 = now() - 10, sg2 = postSig(K.A, G1, 'ok1', ts2, 'fine');
    n.pkt(A, { t: 'msg', id: 'ok1g1', g: G1, text: 'fine', ts: ts2, sg: sg2, pk: K.A.pk }); await wait(20); await n.settle(10);
    ok((n.st.messages.find(x => x.id === 'ok1') || {}).sg === sg2, 'normal signed post keeps sg');
  }
  { // 8. Nostr: a relay streaming junk is capped; malformed / replayed / oversized / wrong-type boxes
    let opened = 0;
    class WS { constructor() { setTimeout(() => this.onopen && this.onopen(), 0); }
      send(r) { const q = JSON.parse(r); if (q[0] !== 'REQ') return; setTimeout(() => { for (let i = 0; i < 5000; i++) this.onmessage({ data: JSON.stringify(['EVENT', q[1], { id: 'e' + i }]) }); this.onmessage({ data: 'null' }); this.onmessage({ data: JSON.stringify(['EOSE', q[1]]) }); }, 0); }
      close() {} }
    const n = await node({ nostrOn: true, contacts: { [A]: { addr: A, nick: 'alice', shared: true, hasprof: true, pk: K.A.pk } } }, { WebSocket: WS, nostrOpen: () => { opened++; return { error: 'x' }; } });
    await n.T.nostrFetch();
    ok(opened > 0 && opened <= 2000, 'relay events capped at 2000, opened ' + opened);
    const boxes = { b1: 'not json', b2: 'null', b3: '{"t":"msg","id":"nb3","text":"hi","ts":"1"}', b4: '{"t":"gi","g":"' + G1 + '","gm":["' + A + '"]}', b5: JSON.stringify({ t: 'msg', id: 'nb5', text: 'x'.repeat(17000), ts: now() }), b6: JSON.stringify({ t: 'msg', id: 'nb6', text: 'from the future', ts: now() + 86400 * 365 }), b7: JSON.stringify({ t: 'msg', id: 'nb6', text: 'replay', ts: now() }) };
    class WS2 { constructor() { setTimeout(() => this.onopen && this.onopen(), 0); }
      send(r) { const q = JSON.parse(r); if (q[0] !== 'REQ') return; setTimeout(() => { for (const id of Object.keys(boxes)) this.onmessage({ data: JSON.stringify(['EVENT', q[1], { id, kind: 1059 }]) }); this.onmessage({ data: JSON.stringify(['EOSE', q[1]]) }); }, 0); }
      close() {} }
    const n2 = await node({ nostrOn: true, contacts: { [A]: { addr: A, nick: 'alice', shared: true, hasprof: true, pk: K.A.pk } } }, { WebSocket: WS2, nostrOpen: ev => { const e = JSON.parse(ev); return { from: A, pk: K.A.pk, w: boxes[e.id], del: '' }; } });
    await n2.T.nostrFetch(); await n2.settle(10);
    ok(!n2.logged.length, 'no errors on malformed boxes: ' + n2.logged.map(String).join(' ').slice(0, 200));
    const ids = n2.st.messages.map(m => m.id);
    ok(!ids.includes('nb3') && !ids.includes('nb5'), 'wrong-type and oversized boxes dropped');
    const f = n2.st.messages.filter(m => m.id === 'nb6');
    ok(f.length === 1 && f[0].ts <= now() + 600, 'future box clamped, replay stored once');
    ok(!Object.keys(n2.st.groups).some(g => g !== G1) && n2.st.groups[G1].members.length === 3, 'non-msg box ignored');
    await n2.T.nostrFetch(); await n2.settle(10);
    ok(n2.st.messages.filter(m => m.id === 'nb6').length === 1, 'second fetch: no duplicate');
  }
  { // 9. a msg without an id was stored with id undefined (String(undefined) passed the id check)
    const n = await node();
    n.pkt(A, { t: 'msg', text: 'no id', ts: now() }); n.pkt(A, { t: 'msg', id: '', text: 'empty id', ts: now() });
    await wait(20); await n.settle(10);
    ok(!n.st.messages.some(m => m.text === 'no id' || m.text === 'empty id'), 'msg without id dropped');
    ok(!n.sent.some(x => x.w.t === 'ack' && !x.w.id), 'no ack without id');
  }
  { // 10. device move: a squatter took/hogged the receive slot (v0.19.3); now a sender holding the code takes it
    const mvKey = rpk => crypto.createHash('sha256').update(Buffer.concat([Buffer.from('yggchat-move-auth1\n'), rpk])).digest();
    const mac = (key, ...p) => crypto.createHmac('sha256', key).update(p.join('\n')).digest('hex').slice(0, 32);
    const hmac = (key, w) => mac(key, 'mh', w.id, String(w.size), String(w.n), w.sha);
    ok(hmac(mvKey(Buffer.alloc(32)), { id: '0011223344556677', size: 5000, n: 6, sha: 'ab' }) === '38e9ffe08232a450924c18c323bbb8b0', 'proof matches the Go vector (move.HeaderMAC)');
    const n = await node();
    const rpk = crypto.randomBytes(32), b64u = b => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    n.ctx.yggMoveNew = a => 'ygm1:' + a + ':' + b64u(rpk);
    n.ctx.yggMoveOpen = () => ({ error: '復号できませんでした' });
    const r = await n.api('move/recv', {}); ok(r.status === 200 && /^ygm1:/.test(r.json.code), 'receive screen opened');
    const key = mvKey(rpk), CH = 864;
    const hdr = (blob, k) => { const w = { t: 'mh', id: crypto.randomBytes(8).toString('hex'), size: blob.length, n: Math.ceil(blob.length / CH), sha: sha(blob) }; if (k) w.ma = hmac(k, w); return w; };
    const chunks = (src, w, blob) => { for (let i = 0; i < w.n; i++) n.pkt(src, { t: 'mc', id: w.id, i, d: blob.subarray(i * CH, (i + 1) * CH).toString('base64') }); };
    const junk = crypto.randomBytes(5000), blob = crypto.randomBytes(3000);
    const evil = hdr(junk); n.pkt(S, evil); await wait(60); await n.settle(20);
    ok(n.sent.filter(x => x.peer === S && x.w.t === 'mha').length === 1, 'squatter gets a free slot (old-sender path)');
    const forged = hdr(junk, mvKey(Buffer.alloc(32))); n.pkt(S, forged); await wait(60); await n.settle(20);
    ok(n.sent.filter(x => x.peer === S && x.w.t === 'mha').length === 1, 'forged proof dropped');
    const real = hdr(blob, key); n.pkt(A, real); await wait(60); await n.settle(20);
    const ha = n.sent.filter(x => x.peer === A && x.w.t === 'mha');
    ok(ha.length === 1 && ha[0].w.ma === mac(key, 'mha', real.id), 'proven sender takes the slot, answer carries proof');
    ok(n.sent.some(x => x.peer === S && x.w.t === 'mng' && x.w.id === evil.id), 'squatter told it lost the slot');
    n.pkt(S, hdr(junk)); n.pkt(S, evil); chunks(S, real, junk.subarray(0, blob.length)); await wait(60); await n.settle(20);
    ok(!n.sent.some(x => x.peer === S && x.w.t === 'mca'), 'squatter chunks not taken');
    chunks(A, real, blob); await wait(30); await n.settle(30);
    ok(n.sent.some(x => x.peer === A && x.w.t === 'mng' && x.w.text === '復号できませんでした'), 'real sender completes the transfer');
    // sender side: header carries the proof; answers only from the code's receiver
    const n2 = await node();
    n2.ctx.yggMoveSeal = () => ({ addr: B, blob: Buffer.from(blob).toString('base64') });
    const code = 'ygm1:' + B + ':' + b64u(rpk);
    const s2 = await n2.api('move/send', { Code: code }); ok(s2.status === 200, 'send started');
    await wait(80); await wait(60); await n2.settle(10);
    const h2 = n2.sent.find(x => x.peer === B && x.w.t === 'mh');
    ok(h2 && h2.w.ma === hmac(key, h2.w), 'PWA sender header carries the proof');
    n2.pkt(S, { t: 'mok', id: h2.w.id }); await wait(60); await n2.settle(10);
    ok(!n2.events.some(e => e.type === 'move' && e.data && e.data.phase === 'done'), 'mok from another node ignored');
    await n2.api('move/send', { Cancel: true });
  }
  { // 11. wireOf dropped "dby" (group unsend by a manager, r2) and would drop the move proof "ma"
    const n = await node();
    const w = n.T.wireOf(JSON.stringify({ t: 'del', g: G1, ref: 'p1', by: A, dby: B, sg: 'x', pk: 'y' }));
    ok(w && w.dby === B, 'dby kept by wireOf');
    ok(n.T.wireOf('{"t":"mh","ma":"ab"}').ma === 'ab' && n.T.wireOf('{"t":"mh","ma":1}') === null, 'ma kept as a string field');
  }

  { // 10. v0.19.4: unsent posts parked on Nostr are recalled (NIP-09 by the box key), the unsend is parked too,
    // and a receiver reading the boxes never shows the post, also from a relay that ignores deletions.
    for (const ignoreDel of [false, true]) {
      const relay = new Map(); let dels = 0;
      class RWS { constructor() { setTimeout(() => this.onopen && this.onopen(), 0); }
        send(r) { const q = JSON.parse(r);
          if (q[0] === 'EVENT') { const e = q[1]; if (e.kind === 5) { dels++; if (!ignoreDel) for (const t of e.tags) if (t[0] === 'e' && relay.has(t[1]) && relay.get(t[1]).pubkey === e.pubkey) relay.delete(t[1]); } else relay.set(e.id, e);
            setTimeout(() => this.onmessage({ data: JSON.stringify(['OK', e.id, true, '']) }), 0); }
          if (q[0] === 'REQ') setTimeout(() => { for (const e of relay.values()) this.onmessage({ data: JSON.stringify(['EVENT', q[1], e]) }); this.onmessage({ data: JSON.stringify(['EOSE', q[1]]) }); }, 0); }
        close() {} }
      const kpOf = a => Object.values(K).find(k => k.addr === a);
      const fakeW = me => ({
        yggNostrWrapK: (pk, pkt) => { const nk = crypto.randomBytes(32).toString('hex'), id = crypto.randomBytes(32).toString('hex');
          return JSON.stringify({ ev: JSON.stringify({ id, pubkey: 'P' + nk, kind: 1059, tags: [['p', 't1']], content: JSON.stringify({ from: me, pk: kpOf(me).pk, w: pkt }) }), id, nk }); },
        yggNostrDel: (nk, id) => JSON.stringify({ id: sha(nk + id), pubkey: 'P' + nk, kind: 5, tags: [['e', id]] }),
        yggNostrOpen: ev => { const c = JSON.parse(JSON.parse(ev).content); return { from: c.from, pk: c.pk, w: c.w, del: '' }; },
      });
      const ME = K.ME.addr;
      const n = await node({ nostrOn: true, contacts: { [A]: { addr: A, nick: 'alice', shared: true, hasprof: true, pk: K.A.pk } } }, { WebSocket: RWS, wasm: fakeW });
      const m = { id: '18f00000000000b1', peer: A, from: ME, nick: 'me', text: 'secret', ts: now(), out: true, status: 'queued' };
      n.st.messages.push(m);
      await n.T.nostrPark(m); await n.settle(10);
      const mm = n.st.messages.find(x => x.id === m.id);
      ok(relay.size === 1 && mm && mm.nostr && mm.nev && mm.nev.length === 1, 'pwa: parked box recorded ' + ignoreDel);
      const r = await n.api('message/delete', { Peer: A, ID: m.id, Everyone: true });
      await wait(30); await n.settle(10);
      ok(r.status === 200 && dels >= 1 && (ignoreDel || relay.size === 0), 'pwa: box recalled on unsend ' + ignoreDel);
      const c = n.st.ctl.find(x => x.peer === A && x.w.t === 'del');
      ok(c && c.park, 'pwa: unsend marked to park');
      await n.T.parkCtl(A); await n.settle(5);
      ok(c.nev && c.nev.length === 1, 'pwa: unsend parked');
      // a group post: the parked copy for A is recalled, the unsend parked for A only
      const vis = await n.api('send', { To: 'g:' + G1, Text: 'group oops' });
      await wait(20);
      const cp = n.st.messages.find(x => x.hid && x.peer === A && x.of === vis.json.id);
      if (cp) { cp.status = 'queued'; await n.T.nostrPark(cp); }
      const before = relay.size;
      await n.api('message/delete', { Peer: 'g:' + G1, ID: vis.json.id, Everyone: true }); await wait(30); await n.settle(10);
      ok(cp && cp.nev && (ignoreDel || relay.size === before - 1), 'pwa: group copy recalled ' + ignoreDel);
      const gc = n.st.ctl.filter(x => x.w.g === G1);
      ok(gc.length === 2 && gc.every(x => !!x.park === (x.peer === A)), 'pwa: group unsend parked for the parked member only');
      await n.T.parkCtl(A); await n.settle(5);
      // the receiver (A) fetches: post never shows, tombstones set, unsend acked
      const ra = makeNode({ kp: K.A, store: { key: K.A.priv, peers: ['wss://x.test/'], nick: 'a', nostrOn: true, contacts: { [ME]: { addr: ME, nick: 'me', shared: true, hasprof: true, pk: K.ME.pk } }, messages: [], groups: { [G1]: { id: G1, name: 'g1', members: [ME, A, B].sort(), owner: ME, v: 1, sv: 1, set: {} } }, blocked: {} }, WebSocket: RWS, wasm: fakeW });
      await ra.ready();
      await ra.T.nostrFetch(); await ra.settle(20); await wait(30);
      ok(!ra.st.messages.some(x => x.id === m.id), 'pwa receiver: unsent 1:1 not shown ' + ignoreDel);
      ok(!!ra.st.gone[ME + '/' + m.id], 'pwa receiver: 1:1 unsend from box applied');
      ok(!ra.st.messages.some(x => x.peer === 'g:' + G1 && x.text === 'group oops'), 'pwa receiver: unsent group post not shown ' + ignoreDel);
      ok(ra.sent.some(x => x.peer === ME && x.w.t === 'ack' && x.w.id === c.w.id), 'pwa receiver: parked unsend acked');
      // the author hears the ack: queue drains, the parked unsend is recalled
      n.pkt(A, { t: 'ack', id: c.w.id }); await wait(30); await n.settle(10);
      ok(!n.st.ctl.some(x => x.w.id === c.w.id) && (ignoreDel || ![...relay.values()].some(e => e.content.includes(c.w.id))), 'pwa: acked unsend drained and recalled');
      ok(!(n.st.nrecall || []).length, 'pwa: recall queue empty');
    }
    // the 90-day hash list outlives the 10-day tombstone (B is a co-admin, so its history relay is taken)
    const n = await node({ groups: { [G1]: { id: G1, name: 'g1', members: [K.ME.addr, A, B].sort(), owner: K.ME.addr, admins: [B], v: 1, sv: 1, set: {} } } });
    const pid = '18f00000000000c1', ts = now() - 100, text = 'old';
    n.pkt(A, { t: 'msg', id: pid + 'g1', g: G1, text, ts, sg: postSig(K.A, G1, pid, ts, text), pk: K.A.pk }); await wait(20); await n.settle(10);
    const sg = Buffer.from(Y.signHex(K.A, 'ygg-gdel1\n' + G1 + '\n' + pid + '\n' + A + '\n'), 'hex').toString('base64').replace(/=+$/, '');
    n.pkt(A, { t: 'del', id: 'cdel1', g: G1, ref: pid, by: A, pk: K.A.pk, sg, ts: now() }); await wait(20); await n.settle(10);
    ok(!n.st.messages.some(x => x.text === text) && Object.keys(n.st.gdelh || {}).length === 1, 'pwa: unsend leaves a hash');
    const pid2 = '18f00000000000c2';
    n.pkt(B, { t: 'ghs', g: G1, id: pid2, by: A, text: 'control', ts, sg: postSig(K.A, G1, pid2, ts, 'control'), pk: K.A.pk }); await wait(20); await n.settle(10);
    ok(n.st.messages.some(x => x.text === 'control'), 'pwa: control relay is taken');
    for (const k in n.st.gdel) n.st.gdel[k].x = now() - 1;
    n.pkt(B, { t: 'ghs', g: G1, id: pid, by: A, text, ts, sg: postSig(K.A, G1, pid, ts, text), pk: K.A.pk }); await wait(20); await n.settle(10);
    ok(!n.st.messages.some(x => x.text === text), 'pwa: relay after the tombstone expired does not resurrect');
  }
  { // nightly r2: a device move whose write failed (storage full) was reported as done, and saveOuter put the moved key over our old data
    const bundle = JSON.stringify({ v: 1, key: 'ab'.repeat(64), store: { nick: 'moved', contacts: {}, messages: [] } });
    const n = await node(undefined, { wasm: () => ({ yggMoveOpenPass: () => ({ plain: bundle }) }) });
    const before = JSON.stringify(n.kv.get('state'));
    n.failPut = true;
    const r = await n.api('move/import', { Pass: 'x', Data: 'y' }); await n.settle(10);
    ok(r.status >= 400, 'pwa: failed move import is reported (' + r.status + ')');
    ok(n.st.nick === 'me' && JSON.stringify(n.kv.get('state')) === before, 'pwa: failed move import keeps our key and data');
    n.failPut = false;
  }
  { // nightly r2: an identity reset whose write failed kept going (old chats under the new ID after reload)
    const n = await node();
    const before = JSON.stringify(n.kv.get('state'));
    n.failPut = true;
    const r = await n.api('identity/reset', { Confirm: true }); await n.settle(10);
    ok(r.status >= 400, 'pwa: failed identity reset is reported (' + r.status + ')');
    ok(Object.keys(n.st.contacts).length === 1 && JSON.stringify(n.kv.get('state')) === before, 'pwa: failed identity reset keeps the chats and key');
    n.failPut = false;
  }
  { // nightly 10-29: a send whose write failed stayed in the localStorage outbox; an identity reset kept it and the next load put the old chat's message back (and sent it from the new ID)
    const n = await node();
    n.failPut = true;
    await n.api('send', { To: A, Text: 'from the old ID' }); await n.settle(10);
    n.failPut = false;
    const r = await n.api('identity/reset', { Confirm: true }); await n.settle(10);
    ok(r.status === 200, 'pwa: reset after a failed send works (' + r.status + ')');
    const n2 = makeNode({ kp: K.ME, store: n.kv.get('state') });
    for (const k of ['yggchat-outbox', 'yggchat-outbox-enc']) { const v = n.ctx.localStorage.getItem(k); if (v != null) n2.ctx.localStorage.setItem(k, v); }
    await n2.ready(); await n2.settle(10);
    ok(!n2.st.messages.some(m => m.text === 'from the old ID'), 'pwa: identity reset drops the old ID\'s outbox');
  }
  { // nightly 10-29: an edit queued while flushCtl was sending an older one to that peer waited for the next hello
    const t0 = now(), ME = K.ME.addr;
    const n = await node({ messages: [{ id: 'o1', peer: A, from: ME, text: 'one', ts: t0 - 50, out: true, status: 'sent' }, { id: 'o2', peer: A, from: ME, text: 'two', ts: t0 - 40, out: true, status: 'sent' }] });
    await n.api('message/edit', { Peer: A, ID: 'o1', Text: 'one!' }); await n.settle(5);
    const e1 = n.sent.find(x => x.peer === A && x.w.t === 'edit' && x.w.ref === 'o1');
    await n.api('message/edit', { Peer: A, ID: 'o2', Text: 'two!' }); await wait(30); await n.settle(5);
    ok(e1, 'pwa: first edit sent');
    if (e1) n.pkt(A, { t: 'ack', id: e1.w.id });
    await wait(50); await n.settle(10);
    ok(n.sent.some(x => x.peer === A && x.w.t === 'edit' && x.w.ref === 'o2'), 'pwa: edit queued during a ctl flush goes out without waiting for a hello');
    const e2 = n.sent.find(x => x.peer === A && x.w.t === 'edit' && x.w.ref === 'o2'); if (e2) n.pkt(A, { t: 'ack', id: e2.w.id });
    await n.settle(10);
  }
  { // nightly 10-29: a passcode change whose write failed was reported as failed but stayed in memory: the next save encrypted the store with the passcode the user was told wasn't set (or, removing it, wrote it in plain text)
    const n = await node();
    n.failPut = true;
    const r = await n.api('passcode', { Old: '', New: 'pass1234' }); await n.settle(10);
    n.failPut = false;
    ok(r.status >= 400, 'pwa: failed passcode change is reported (' + r.status + ')');
    await n.api('nick', { Nick: 'after' }); await n.settle(10);
    const s1 = n.kv.get('state');
    ok(s1 && !s1.enc && s1.nick === 'after', 'pwa: failed passcode set leaves the store unencrypted');
    ok((await n.api('passcode', { Old: '', New: 'pass1234' })).status === 200, 'pwa: passcode set');
    await n.settle(10);
    n.failPut = true;
    const r2 = await n.api('passcode', { Old: 'pass1234', New: '' }); await n.settle(10);
    n.failPut = false;
    ok(r2.status >= 400, 'pwa: failed passcode removal is reported (' + r2.status + ')');
    await n.api('nick', { Nick: 'after2' }); await n.settle(10);
    const s2 = n.kv.get('state');
    ok(s2 && s2.enc && s2.enc.ct && !s2.contacts, 'pwa: failed passcode removal keeps the store encrypted');
  }
  { // minor 12-06: between a reset/move and the reload (0.3-0.7 s) an old contact's message was stored (and acked) in the new history
    const n = await node();
    const r = await n.api('identity/reset', { Confirm: true }); await n.settle(10);
    ok(r.status === 200, 'pwa: reset ok (' + r.status + ')');
    const sent0 = n.sent.length;
    n.pkt(A, { t: 'msg', id: 'late1', text: 'to the old ID', ts: now() }); await wait(20); await n.settle(10);
    ok(!n.st.messages.some(m => m.id === 'late1'), 'pwa: message after reset not kept in memory');
    const s1 = n.kv.get('state');
    ok(s1 && !(s1.messages || []).some(m => m.id === 'late1') && !(s1.contacts || {})[A], 'pwa: message after reset not written to the new history');
    ok(!n.sent.slice(sent0).some(x => x.w.t === 'ack'), 'pwa: message after reset not acked (sender keeps it)');
    const r2 = await n.api('send', { To: A, Text: 'too late' }); await n.settle(10);
    ok(r2.status >= 400 && !n.ctx.localStorage.getItem('yggchat-outbox'), 'pwa: send after reset refused, nothing in the outbox (' + r2.status + ')');
  }
  { // minor 12-06: names/bio/avatar were cut by UTF-16 unit (shorter than native, or in half), so a long emoji group name hashed differently from the host's
    const n = await node();
    const nick = '😀'.repeat(20), av = '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}';
    n.pkt(A, { t: 'prof', nick, bio: '𠮷'.repeat(150), av }); await wait(20); await n.settle(10);
    const c = n.st.contacts[A];
    ok(c.nick === nick, 'pwa: 20-emoji nick kept whole (' + c.nick.length + ')');
    ok(Array.from(c.bio).length === 140 && !/[\ud800-\udbff]$/.test(c.bio), 'pwa: bio cut at 140 code points, no half character');
    ok(c.avatar === av, 'pwa: flag avatar (7 code points) kept whole');
  }
  { // minor 12-06: the finger plan was cut one UTF-16 unit at a time (quadratic, and could end on half an emoji)
    const n = await node();
    const pre = 'aaa' + 'あ'.repeat(498); // 1497 bytes: + half an emoji (3 bytes as U+FFFD) fit in 1500
    const r = await n.api('finger', { On: true, Plan: pre + '😀' + 'tail' });
    const t0 = Date.now(); await n.api('finger', { On: true, Plan: 'b'.repeat(60000) }); const dt = Date.now() - t0;
    ok(r.status === 200 && r.json.plan === pre, 'pwa: finger plan cut before the emoji, not in it (' + r.status + ', ' + JSON.stringify(r.json && r.json.plan.slice(-2)) + ')');
    ok(dt < 300, 'pwa: a 60 KB plan is cut quickly (' + dt + ' ms)');
  }
  clearInterval(keep);
  console.log(passes + ' passed, ' + fails + ' failed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.log('CRASH', e); process.exit(2); });
