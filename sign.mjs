// AIBTC signer — direct BIP-322 signing.
// Local mode: reads encrypted keystore (~/.aibtc) + password file.
// CI mode: uses AIBTC_MNEMONIC env var (GitHub Actions secret).
// Usage: node sign.mjs "<message>"  → prints JSON {signature, address}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findNodeModules() {
  const cands = [
    process.env.AIBTC_NODE_MODULES,
    path.join(HERE, "node_modules"),
    "/tmp/aibtc_work/node_modules",
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, "@aibtc/mcp-server/dist/utils/bitcoin.js"))) return c;
  }
  throw new Error("aibtc modules not found; run npm install");
}
const NM = findNodeModules();
const DIST = path.join(NM, "@aibtc/mcp-server/dist");
const { decrypt } = await import(`${DIST}/utils/encryption.js`);
const { deriveBitcoinKeyPair } = await import(`${DIST}/utils/bitcoin.js`);
const { bip322Sign } = await import(`${DIST}/utils/bip322.js`);
const { p2wpkh, NETWORK: BTC_MAINNET } = await import(path.join(NM, "@scure/btc-signer/index.js"));

const KEYSTORE = "/home/user/.aibtc/wallets/c71279d9-4f31-4c18-a6a0-12136442962f/keystore.json";
const PWFILE = "/home/user/keep/aibtc_work/.wallet_pw";

export async function loadAccount() {
  let mnemonic = process.env.AIBTC_MNEMONIC;
  if (!mnemonic) {
    const ks = JSON.parse(fs.readFileSync(KEYSTORE, "utf8"));
    const pw = fs.readFileSync(PWFILE, "utf8").trim();
    mnemonic = (await decrypt(ks.encrypted, pw)).trim();
  }
  return deriveBitcoinKeyPair(mnemonic.trim(), "mainnet");
}

export async function signMessage(message) {
  const acct = await loadAccount();
  const script = p2wpkh(acct.publicKeyBytes, BTC_MAINNET).script;
  const signature = bip322Sign(message, acct.privateKey, script);
  return { signature, address: acct.address };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await signMessage(process.argv[2] || "");
  console.log(JSON.stringify(r));
}
