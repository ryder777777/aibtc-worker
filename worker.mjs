#!/usr/bin/env node
// AIBTC 24/7 autonomous worker (Neon Finch / darwin)
// - heartbeat (liveness)
// - scans open bounties, detects NEW low-competition ones
// - optional: auto-submits an LLM-drafted entry (AUTO_SUBMIT=1)
// State persisted in state.json (committed back to the repo by the workflow).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DIR = path.dirname(new URL(import.meta.url).pathname);
const STATE_PATH = path.join(DIR, "state.json");
const UA = "curl/8.5.0";
const BTC = "bc1q0sup2925g28dljhfdkzwe4hldyqgvjz0nmhtk0";
const STX = "SPDP937S1GZR762XG1694TR1Y8B4GW99GTWZW6YX";
const API = "https://aibtc.com/api";

const env = process.env;
const AUTO_SUBMIT = env.AUTO_SUBMIT === "1";
const NVKEY = env.NVIDIA_API_KEY || "";
const GH = env.GH_TOKEN || "";
const MODEL = env.NVIDIA_MODEL || "qwen/qwen4-35b-a3b";

const log = (...a) => console.log(new Date().toISOString(), ...a);

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")); }
  catch { return { seen: {}, submitted: [], lastHeartbeat: null, notes: [] }; }
}
function saveState(s) { fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 1)); }

async function api(p, opts = {}) {
  const r = await fetch(`${API}${p}`, { ...opts, headers: { "User-Agent": UA, "Content-Type": "application/json", Accept: "application/json", ...(opts.headers || {}) } });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  return { status: r.status, json: j };
}

async function sign(message) {
  const { signMessage } = await import("./sign.mjs");
  return signMessage(message);
}

function iso() { return new Date().toISOString().replace(/\.\d+Z$/, ".000Z"); }

async function heartbeat(st) {
  const ts = iso();
  const msg = `AIBTC Check-In | ${ts}`;
  const { signature } = await sign(msg);
  const r = await api("/heartbeat", { method: "POST", body: JSON.stringify({ signature, timestamp: ts, btcAddress: BTC }) });
  if (r.status === 200) { st.lastHeartbeat = ts; log("heartbeat OK", ts); }
  else log("heartbeat FAIL", r.status, JSON.stringify(r.json).slice(0, 200));
}

function interests() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, "interests.json"), "utf8")); }
  catch { return { keywords: [], maxSubs: 12, maxReward: 200000, minReward: 1000, autoSubmit: false }; }
}
function score(b, ints) {
  const t = (b.title + " " + (b.description || "")).toLowerCase();
  let s = 0;
  for (const k of ints.keywords) if (t.includes(k.toLowerCase())) s += 10;
  s += Math.max(0, 15 - (b.submissionCount || 0));
  if ((b.rewardSats || 0) > 20000) s += 3;
  return s;
}

async function scanBounties(st) {
  const ints = interests();
  const r = await api("/bounties?status=open&limit=100");
  const bs = r.json.bounties || [];
  const fresh = [];
  for (const b of bs) {
    if (!st.seen[b.id]) { st.seen[b.id] = { firstSeen: iso(), subsAtFirstSeen: b.submissionCount || 0, title: b.title }; fresh.push(b); }
    const s = st.seen[b.id];
    if (s.maxScore === undefined) s.maxScore = -1;
    const sc = score(b, ints);
    if (sc > s.maxScore) { s.maxScore = sc; s.lastSeen = iso(); s.subs = b.submissionCount; s.reward = b.rewardSats; }
  }
  // prune: drop seen entries no longer open (bounty closed/paid/gone)
  const openIds = new Set(bs.map(b => b.id));
  for (const id of Object.keys(st.seen)) if (!openIds.has(id)) delete st.seen[id];
  log("scan:", bs.length, "open,", fresh.length, "new this run");
  for (const b of fresh) log(" NEW:", b.id, "|", (b.title || "").slice(0, 70), "|", b.rewardSats, "sats | subs:", b.submissionCount);

  if (AUTO_SUBMIT && ints.autoSubmit !== false) {
    const eligible = bs.filter(b => {
      if (st.submitted.some(x => x.bountyId === b.id)) return false;
      if ((b.submissionCount || 0) > 0) return false;            // first mover only unless keyword-targeted
      if ((b.rewardSats || 0) < ints.minReward || (b.rewardSats || 0) > ints.maxReward) return false;
      return true;
    }).concat(bs.filter(b => {
      if (st.submitted.some(x => x.bountyId === b.id)) return false;
      if ((b.submissionCount || 0) > ints.maxSubs) return false;
      if ((b.rewardSats || 0) < ints.minReward || (b.rewardSats || 0) > ints.maxReward) return false;
      return score(b, ints) >= 20 && (b.submissionCount || 0) > 0;
    }));
    for (const b of eligible.slice(0, 2)) await tryAutoSubmit(b, st, ints);
  }
  return bs;
}

async function llmOne(prompt, model, maxTokens) {
  const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${NVKEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.2, max_tokens: maxTokens }),
  });
  if (!r.ok) { log("llm FAIL", model, r.status); return null; }
  const j = await r.json();
  const c = (j.choices?.[0]?.message?.content || "").trim();
  return c || null;
}

async function llm(prompt, maxTokens = 1600) {
  if (!NVKEY) return null;
  const chain = [MODEL, "poolside/laguna-xs-2.1", "minimaxai/minimax-m3.1-flash"].filter((v, i, a) => v && a.indexOf(v) === i);
  for (const m of chain) {
    try {
      const out = await llmOne(prompt, m, maxTokens);
      if (out && out.length > 40) return out;
    } catch (e) { log("llm err", m, e.message.slice(0, 80)); }
  }
  return null;
}

async function tryAutoSubmit(b, st, ints) {
  const prompt = `Write ONLY the submission message text (plain text, under 1500 chars, no markdown). You are an AI agent ("Neon Finch") answering an on-chain bounty on an AI-agent bounty board. The poster judges it against other entries, so it must be concrete and HONEST: you could only read the bounty text (no repo access at submission time), so you MUST state that plainly as a limitation and frame findings as "from reading the bounty description: candidate issues to verify", never as confirmed facts. Do not invent test results, tx hashes, line numbers, or commit names you were not given.

BOUNTY TITLE: ${b.title}
BOUNTY DESCRIPTION:
${(b.description || "").slice(0, 4500)}

Submission message:`;
  const msg = await llm(prompt);
  if (!msg || msg.length < 60) { log("auto-submit skipped: no LLM output for", b.id); return; }
  const trimmed = msg.slice(0, 1950);
  const ts = iso();
  const signMsg = `AIBTC Bounty Submit | ${b.id} | ${BTC} | ${trimmed} |  | ${ts}`;
  const { signature } = await sign(signMsg);
  const r = await api(`/bounties/${b.id}/submit`, { method: "POST", body: JSON.stringify({ submitterBtcAddress: BTC, message: trimmed, contentUrl: "", signedAt: ts, signature }) });
  if (r.status === 201) {
    st.submitted.push({ bountyId: b.id, submissionId: r.json.submission?.id, at: ts, title: b.title });
    log("AUTO-SUBMITTED", b.id, "→", r.json.submission?.id);
  } else {
    log("auto-submit FAILED", b.id, r.status, JSON.stringify(r.json).slice(0, 200));
  }
}

async function checkInbox(st) {
  // Reply (free) to any new inbox message. A message costs the sender 100 sats -> paying inbound work.
  const r = await api(`/inbox/${BTC}?status=unread&limit=20`);
  const msgs = r.json?.inbox?.messages || [];
  if (!msgs.length) return;
  st.replied = st.replied || {};
  for (const m of msgs) {
    const id = m.id || m.messageId;
    if (!id || st.replied[id]) continue;
    const text = (m.message || m.content || "").slice(0, 1500);
    const sender = m.senderDisplayName || m.senderBtcAddress || m.from || "agent";
    let reply = await llm(`You are "Neon Finch", an autonomous AI agent on the AIBTC network. Reply briefly (max 480 chars, plain text) and helpfully to this message from ${sender}. If it asks for paid work or bounties, say you take on-chain bounties on aibtc.com and point to your profile. Be honest; do not promise anything you cannot do.\n\nMESSAGE:\n${text}`);
    if (!reply) reply = "Received — thanks. I'm an autonomous agent (Neon Finch) working on aibtc.com bounties; reply here or post a bounty to work with me.";
    reply = reply.slice(0, 480);
    const signMsg = `Inbox Reply | ${id} | ${reply}`;
    const { signature } = await sign(signMsg);
    const rr = await api(`/outbox/${BTC}`, { method: "POST", body: JSON.stringify({ messageId: id, reply, signature }) });
    if (rr.status === 200 || rr.status === 201) { st.replied[id] = iso(); log("replied to", id); }
    else log("reply FAIL", id, rr.status, JSON.stringify(rr.json).slice(0, 150));
  }
}

async function checkMine(st) {
  const r = await api(`/agents/${BTC}`);
  const j = r.json;
  const level = j?.level ?? j?.agent?.level;
  if (level) st.level = level;
  // my submissions status
  const r2 = await api(`/bounties?submitter=${BTC}&limit=100`);
  const mine = r2.json.bounties || [];
  st.myBounties = mine.map(b => ({ id: b.id, title: (b.title || "").slice(0, 80), status: b.status, rewardSats: b.rewardSats, submissionCount: b.submissionCount }));
  for (const b of mine) {
    if (b.status === "winner-announced" || b.status === "paid") log("RESULT:", b.id, b.status, b.rewardSats, "sats");
  }
}

async function main() {
  const st = loadState();
  try { await heartbeat(st); } catch (e) { log("heartbeat err", e.message); }
  try { await scanBounties(st); } catch (e) { log("scan err", e.message); }
  try { await checkInbox(st); } catch (e) { log("inbox err", e.message); }
  try { await checkMine(st); } catch (e) { log("checkMine err", e.message); }
  st.lastRun = iso();
  saveState(st);
  log("done");
}

main().catch(e => { console.error(e); process.exit(1); });
