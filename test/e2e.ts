// Headless recipient used to test the whole path without VS Code:
// invite -> relay -> WebRTC -> snapshot -> prompt (+ local edit sync) -> live events -> patch -> end.
//
//   node dist/e2e.mjs <invite-file> <project-dir> [--relay-only]
//
// E2E_SCENARIO:
//   end    (default) one task, then the recipient ends the session
//   wrap   one task, then "Wrap up" (conclude) which ends the session
//   budget   tasks until the allocation is used up: the session stays open (it can be
//            extended), says so with a "limit" notice, and the recipient ends it
//   handover the second task reaches 90%: the sharer starts a hand-over on its own,
//            then the limit is used up

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { unzipSync } from 'fflate';
import { Link } from '../shared/link';
import { Message, PROTOCOL_VERSION, Usage, allocationRatio, decodeInvite } from '../shared/protocol';
import { ProjectMirror } from '../extension/src/mirror';

const [inviteFile, projectDir, flag] = process.argv.slice(2);
const relayOnly = flag === '--relay-only';
const scenario = process.env.E2E_SCENARIO || 'end';
/** Chat only: the recipient shares no project. */
const chat = scenario === 'chat';
const prompt = process.env.E2E_PROMPT || 'Say hello';
const t0 = Date.now();
const ms = () => `${Date.now() - t0}ms`;
const fail = (msg: string) => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};
setTimeout(() => fail('timed out'), Number(process.env.E2E_TIMEOUT || 90_000));

async function main(): Promise<void> {
  for (let i = 0; !existsSync(inviteFile); i++) {
    if (i > 100) fail('no invite file');
    await new Promise((r) => setTimeout(r, 100));
  }
  const invite = decodeInvite(await readFile(inviteFile, 'utf8'));
  const mirror = new ProjectMirror(projectDir, { exclude: [], maxFileBytes: 5 * 1024 * 1024 });
  let helloSent = false;
  let readyOnce = false;
  let sent = false;
  let n = 0;
  let usage: Usage | null = null;
  let autoId = '';
  let dropped = false;
  let autoDone = false;
  let limitNotice = false;
  const events: string[] = [];
  let patched: Record<string, string> = {};

  const link: Link = new Link({
    relay: invite.relay,
    sid: invite.sid,
    token: invite.token,
    key: invite.key,
    role: 'recipient',
    rtc: relayOnly ? null : (RTCPeerConnection as unknown as new (c: RTCConfiguration) => globalThis.RTCPeerConnection),
    log: (...a) => process.env.E2E_VERBOSE && console.log('  [link]', ...a),
    cid: 'first-window',
    onState: (s, peer) => {
      console.log(`[${ms()}] state=${s} peer=${peer}`);
      if (peer && !helloSent && (s === 'relay' || s === 'p2p')) {
        helloSent = true;
        void link.send({ t: 'hello', role: 'recipient', v: PROTOCOL_VERSION, share: !chat, name: 'Tester', cid: 'first-window' });
        // Optional earlier-session context, sent right after hello like the extension does.
        if (process.env.E2E_CONTEXT)
          void link.send({ t: 'context', title: 'Test session', level: 'Overview', text: process.env.E2E_CONTEXT, tokens: 50 });
      }
    },
    onMessage: (m: Message) => void onMessage(m).catch((e) => fail((e as Error).message)),
  });

  const sendPrompt = async (text: string, conclude = false, model?: string) => {
    const d = chat ? { deletes: [] as string[], zip: undefined, changed: 0 } : await mirror.delta();
    const id = `p${++n}`;
    await link.send({ t: 'prompt', id, text, deletes: d.deletes, conclude, model }, d.zip);
    console.log(`[${ms()}] ${conclude ? 'wrap up' : 'prompt'} ${id} sent with ${d.changed} changed file(s) via ${link.isP2P ? 'P2P' : 'relay'}`);
  };

  /**
   * Another window joins with the same invite while this one is connected: it must be
   * turned away (by the relay, or by the sharer when the relay is older and lets it
   * replace this window), and this window must keep working.
   */
  async function secondWindow(oldRelay: boolean): Promise<void> {
    const verdict = await new Promise<string>((resolve) => {
      let said = false;
      const other: Link = new Link({
        relay: invite.relay,
        sid: invite.sid,
        token: invite.token,
        key: invite.key,
        role: 'recipient',
        rtc: null,
        // oldRelay: no cid for the relay (it then replaces us, like an older relay would),
        // but the hello still says which window it is, so the sharer can turn it away.
        cid: oldRelay ? undefined : 'second-window',
        onState: (s, peer) => {
          if (peer && s === 'relay' && !said) {
            said = true;
            void other.send({ t: 'hello', role: 'recipient', v: PROTOCOL_VERSION, share: true, name: 'Intruder', cid: 'second-window' });
          }
        },
        onMessage: (m) => {
          if (m.h.t === 'in_use') {
            other.close(false);
            resolve('in_use from the sharer');
          }
          if (m.h.t === 'ready' || (m.h.t === 'hello' && m.h.hasWorkspace)) resolve(`let in (${m.h.t})`);
        },
        onClosedByRelay: (code) => resolve(code === 4009 ? 'refused by the relay (4009)' : `closed ${code}`),
      });
      void other.start();
      setTimeout(() => resolve('no answer'), 15_000);
    });
    console.log(`[${ms()}] second window: ${verdict}`);
    if (!/4009|in_use/.test(verdict)) fail(`second window was not turned away: ${verdict}`);
    if (oldRelay) await new Promise((r) => setTimeout(r, 4_000)); // this window reconnects
  }

  async function onMessage(m: Message): Promise<void> {
    const h = m.h;
    if (h.t === 'hello') {
      if (h.usage) usage = h.usage;
      if (process.env.E2E_EXPECT_NAME && h.name !== process.env.E2E_EXPECT_NAME) fail(`expected the sharer's name ${process.env.E2E_EXPECT_NAME}, got ${h.name}`);
      if (process.env.E2E_EXPECT_NAME && invite.name !== process.env.E2E_EXPECT_NAME) fail('the invite did not carry the sharer\'s name');
      if (chat && (!h.chatOnly || !h.hasWorkspace)) fail('sharer did not switch to chat-only mode');
      if (!h.hasWorkspace && !sent) {
        sent = true;
        const s = await mirror.snapshot();
        const names = Object.keys(unzipSync(s.zip));
        if (names.some((x) => x === '.env' || x.endsWith('/.env'))) fail('.env was included in the snapshot');
        if (!relayOnly) for (let i = 0; i < 50 && !link.isP2P; i++) await new Promise((r) => setTimeout(r, 100));
        const t = Date.now();
        await link.send({ t: 'snapshot', files: s.files }, s.zip);
        console.log(`[${ms()}] snapshot sent: ${s.files} files, ${(s.zip.length / 1024).toFixed(0)} KiB via ${link.isP2P ? 'P2P' : 'relay'} in ${Date.now() - t}ms`);
      }
    } else if (h.t === 'ready') {
      console.log(`[${ms()}] sharer ready: ${h.files} files`);
      // Local edit after the snapshot: must reach the sharer with the prompt.
      if (!chat) await writeFile(join(projectDir, 'delta-check.txt'), 'edited locally after snapshot\n');
      if (readyOnce) return; // a reconnect says ready again
      readyOnce = true;
      if (scenario === 'second' || scenario === 'second-old') await secondWindow(scenario === 'second-old');
      await sendPrompt(prompt);
    } else if (h.t === 'ev') {
      const e = h.ev;
      const line =
        e.k === 'text'
          ? `text: ${e.text.replace(/\n/g, ' ').slice(0, 120)}`
          : e.k === 'tool'
            ? `tool ${e.name}: ${e.summary}`
            : e.k === 'tool_result'
              ? `result${e.isError ? ' (error)' : ''}: ${e.output.slice(0, 80).replace(/\n/g, ' ')}`
              : `status: ${e.text}`;
      events.push(line);
      console.log(`[${ms()}]   ${line}`);
      // The connection silently dies mid-task (nothing arrives, nothing errors), then comes
      // back: the sharer must notice the missing acks and send everything again.
      if (scenario === 'drop' && !dropped) {
        dropped = true;
        const l = link as unknown as { onFrame: (f: Uint8Array) => void };
        const real = l.onFrame.bind(link);
        l.onFrame = () => {};
        console.log(`[${ms()}] dropping everything for 7s`);
        setTimeout(() => {
          l.onFrame = real;
          console.log(`[${ms()}] connection back`);
        }, 7_000);
      }
      // End while Claude is still working: its edits so far must still reach us.
      if (scenario === 'midtask' && e.k === 'tool_result' && events.length === 4) {
        console.log(`[${ms()}] ending the session mid-task`);
        await link.send({ t: 'end', reason: 'test ended mid-task' });
      }
    } else if (h.t === 'usage') {
      usage = h.usage;
      const u = h.usage;
      const r = allocationRatio(u);
      console.log(`[${ms()}] usage: ${r !== null ? `${Math.round(r * 100)}%` : `$${u.usedUsd}`}${u.plan ? ` (plan ${u.plan.used}/${u.plan.share} pts)` : ''} · ${u.tasks} task(s) · ${u.state}`);
    } else if (h.t === 'patch') {
      if (chat) fail('chat-only session sent file changes');
      const files = m.body?.length ? unzipSync(m.body) : {};
      patched = { ...patched, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextDecoder().decode(v)])) };
      console.log(`[${ms()}] patch${h.final ? ' (final)' : ''}: ${h.files.map((f) => `${f.op} ${f.path}`).join(', ')}`);
    } else if (h.t === 'turn_done') {
      if (autoId && h.id === autoId) autoDone = h.ok;
      console.log(`[${ms()}] turn ${h.id} done ok=${h.ok} model=${h.model}${h.error ? ` error=${h.error}` : ''}${h.costUsd ? ` cost=$${h.costUsd.toFixed(4)}` : ''}`);
      if (scenario === 'model' && h.id === 'p2') {
        if (!h.ok) fail(h.error || 'second task failed');
        if (!/sonnet/i.test(h.model || '')) fail(`expected the second task on Sonnet, got ${h.model}`);
        await link.send({ t: 'end', reason: 'test finished' });
        return;
      }
      if (h.id !== 'p1' || scenario === 'midtask') return; // a stopped task reports ok=false on purpose
      if (!h.ok) fail(h.error || 'turn failed');
      if (!events.length) fail('no live events received');
      if (chat) {
        if (events.some((e) => /^tool (Write|Edit|MultiEdit)/.test(e))) fail('Claude wrote files in chat-only mode');
        await link.send({ t: 'end', reason: 'test finished' });
        return;
      }
      if (process.env.E2E_EXPECT_MOCK) {
        const out = patched['MOCK_OUTPUT.md'];
        if (!out?.includes(prompt)) fail('patch did not contain the expected file');
        if (!out.includes('edited locally after snapshot')) fail('local edit did not reach the sharer');
      }
      if (scenario === 'end' || scenario === 'drop' || scenario.startsWith('second')) await link.send({ t: 'end', reason: 'test finished' });
      else if (scenario === 'wrap') await sendPrompt('', true);
      else if (scenario === 'budget' || scenario === 'handover') await sendPrompt('second task');
      else if (scenario === 'model') await sendPrompt(process.env.E2E_PROMPT2 || 'Say hi in five words.', false, 'sonnet');
    } else if (h.t === 'auto') {
      autoId = h.id;
      console.log(`[${ms()}] sharer started a hand-over: ${h.id}`);
    } else if (h.t === 'notice') {
      console.log(`[${ms()}] notice (${h.kind}): ${h.text}`);
      if (h.kind === 'limit') {
        limitNotice = true;
        if (usage?.state !== 'exhausted') fail(`expected exhausted usage, got ${usage?.state}`);
        // The session must still be open (for an extension): end it ourselves.
        await link.send({ t: 'end', reason: 'test finished after the limit' });
      }
    } else if (h.t === 'end') {
      console.log(`[${ms()}] sharer ended the session: ${h.reason}`);
      if (scenario === 'budget' || scenario === 'handover') {
        if (usage?.state !== 'exhausted') fail(`expected exhausted usage, got ${usage?.state}`);
        if (process.env.E2E_EXPECT_PLAN && !(usage?.plan && usage.plan.used >= usage.plan.share))
          fail(`expected the plan share to be used up, got ${JSON.stringify(usage?.plan)}`);
        if (!limitNotice) fail('no "limit used up" notice before the end');
        if (!/recipient|after the limit/.test(h.reason)) fail(`the session should stay open until the recipient ends it, got: ${h.reason}`);
      }
      if (scenario === 'handover') {
        if (!autoId) fail('the sharer did not start a hand-over at 90%');
        if (!autoDone) fail('the hand-over task did not finish');
      }
      if (scenario === 'budget' && autoId) fail('no hand-over expected when the limit jumps straight past 100%');
      if (scenario === 'wrap') {
        if (!events.some((e) => /wrap up/i.test(e))) fail('wrap-up instructions did not reach Claude');
        if (!/wrapped up/.test(h.reason)) fail('end reason should say the session was wrapped up');
      }
      if (scenario === 'end' && !/recipient/.test(h.reason)) fail('end reason should say the recipient ended it');
      if (scenario === 'drop' && !patched['MOCK_OUTPUT.md']) fail('the changes sent while the connection was down never arrived');
      if (scenario === 'midtask' && !patched['MOCK_OUTPUT.md']) fail('changes made before the session ended were not sent');
      console.log(`PASS ${scenario} (${link.isP2P ? 'P2P' : 'relay'}) in ${ms()}`);
      setTimeout(() => {
        link.close();
        process.exit(0);
      }, 200);
    } else if (h.t === 'error') {
      fail(h.message);
    }
  }

  await link.start();
}

main().catch((e) => fail((e as Error).message));
