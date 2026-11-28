import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const { addShare, getJob, cancelJob, _clearJobs } = await import("../vaults.mjs");
const { previewCollect, startCollectFees, shareForAddress } = await import("../vault-actions.mjs");

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (id, done) => { for (let i = 0; i < 300; i++) { const j = getJob(id); if (done(j)) return j; await wait(5); } throw new Error("job never got there: " + JSON.stringify(getJob(id))); };
const WETH = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 };
const VVV = { address: "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf", symbol: "VVV", decimals: 18 };

async function fresh() {
  for (const r of db.listWalletBookRows()) db.deleteWallet(r.id);
  _clearJobs();
  const acct = privateKeyToAccount(generatePrivateKey());
  const inspect = async () => ({ name: "Family vault", type: "secure", localPartyId: "Laptop-1A2", signers: ["Laptop-1A2", "Phone-7C3"], threshold: 2, encrypted: false, address: acct.address.toLowerCase() });
  const share = await addShare({ content: "stand-in share" }, { inspect });
  return { share, address: acct.address.toLowerCase(), checksum: acct.address };
}
/** Stands in for the chain: who owns the position and what a collect would pay. */
const chain = ({ owner, pays = [50000000000000000n, 3000000000000000000n] }) => ({
  readContract: async () => owner,
  simulateContract: async () => ({ result: pays }),
});

test("preview: what collecting would pay, read from the chain, and who approves", async () => {
  const { share, address, checksum } = await fresh();
  const p = await previewCollect({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client: chain({ owner: checksum }) });
  assert.equal(p.summary, "Collect 0.05 WETH + 3 VVV in fees from WETH/VVV position #1234567 on Base, to Family vault");
  assert.deepEqual(p.share, { id: share.id, name: "Family vault", kind: "secure_vault", encrypted: false, mine: "Laptop-1A2", other: "Phone-7C3" });
  assert.deepEqual([p.pool, p.chain, p.recipient, p.token_id], ["WETH/VVV", "Base", address, "1234567"]);
  assert.match(p.contract, /^0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1$/);

  const someoneElse = privateKeyToAccount(generatePrivateKey()).address;
  await assert.rejects(() => previewCollect({ walletAddress: address, tokenId: "1", token0: WETH, token1: VVV }, { client: chain({ owner: someoneElse }) }), /Position #1 belongs to 0x.*not to Family vault/);
  await assert.rejects(() => previewCollect({ walletAddress: address, tokenId: "1", token0: WETH, token1: VVV }, { client: chain({ owner: checksum, pays: [0n, 0n] }) }), /no fees to collect/);
  await assert.rejects(() => previewCollect({ walletAddress: "0x" + "11".repeat(20), tokenId: "1" }, { client: chain({ owner: checksum }) }), /No vault share in the app owns this position/);
  assert.equal(shareForAddress(address.toUpperCase().replace("0X", "0x")).id, share.id);
});

test("collect: QR code, the other device signs and sends, the result is reported and logged", async () => {
  const { share, address, checksum } = await fresh();
  const client = chain({ owner: checksum });
  const stages = [];
  const run = async ctx => {
    assert.equal(ctx.address, address);
    await ctx.onQRCodeReady("vultisig://vultisig.com?type=SignTransaction&jsonData=collect");
    ctx.onDeviceJoined("Phone-7C3", 2, 2);
    ctx.setStage("Signed by both. Waiting for the transaction to appear on Base…");
    stages.push(getJob(jobId).stage);
    await wait(10);
    return { tx_hash: "0x" + "ab".repeat(32), seen: true, sent_by: "the other device", collected0: 0.05, collected1: 3, sym0: "WETH", sym1: "VVV", value_usd: 150, unpriced: [] };
  };
  const job = await startCollectFees({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client, run, qrSvg: async () => "<svg/>" });
  const jobId = job.id;
  assert.equal(job.purpose, "collect_fees");
  assert.match(job.message, /^Collect 0\.05 WETH \+ 3 VVV in fees from WETH\/VVV position #1234567 on Base, to Family vault$/);
  assert.equal(job.vault_id, share.id);

  const done = await until(jobId, j => j.status === "done");
  assert.deepEqual(stages, ["Signed by both. Waiting for the transaction to appear on Base…"]);
  assert.deepEqual([done.result.seen, done.result.value_usd, done.result.sent_by], [true, 150, "the other device"]);
  const row = db.getTradeHistory("uniswap", 5)[0];
  assert.deepEqual([row.action, row.asset, row.pnl], ["COLLECT FEES", "WETH/VVV", 150]);
  const saved = JSON.parse(row.result_json);
  assert.deepEqual([saved.tokenId, saved.collectHash, saved.wallet, saved.signedWith], ["1234567", "0x" + "ab".repeat(32), "Family vault", "vault and its other device"]);
});

test("collect: a refusal logs nothing, and after both have signed it cannot be cancelled away", async () => {
  const { address, checksum } = await fresh();
  const client = chain({ owner: checksum });
  const before = db.getTradeHistory("uniswap", 50).length;

  const refuse = async () => { throw new Error("Relay signing failed: peer rejected"); };
  const f = await until((await startCollectFees({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client, run: refuse })).id, j => j.status === "failed");
  assert.match(f.error, /peer rejected/);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before);

  // Not started at all when the chain says there is nothing to collect
  await assert.rejects(() => startCollectFees({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client: chain({ owner: checksum, pays: [0n, 0n] }) }), /no fees to collect/);

  // Signed, then the owner closes the dialog: the outcome is still followed and recorded
  let release; const landed = new Promise(r => { release = r; });
  const slow = async ctx => { ctx.setStage("Signed by both. Waiting…"); await landed; return { tx_hash: "0x" + "cd".repeat(32), seen: true, sent_by: "the other device", collected0: 1, collected1: 0, sym0: "WETH", sym1: "VVV", value_usd: 1670, unpriced: [] }; };
  const job = await startCollectFees({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client, run: slow });
  await until(job.id, j => !!j.stage);
  assert.notEqual(cancelJob(job.id).status, "cancelled");                 // nothing left to cancel: it is on its way
  release();
  assert.equal((await until(job.id, j => j.status === "done")).result.value_usd, 1670);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before + 1);

  // Signed but never seen on chain: said plainly, and not written into the history as collected
  const unseen = async ctx => { ctx.setStage("Signed by both. Waiting…"); return { tx_hash: null, seen: false, note: "Both devices signed, but the transaction has not appeared on Base yet.", collected0: null, collected1: null, value_usd: null }; };
  const u = await until((await startCollectFees({ walletAddress: address, tokenId: "1234567", token0: WETH, token1: VVV }, { client, run: unseen })).id, j => j.status === "done");
  assert.equal(u.result.seen, false);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before + 1);      // not recorded as a collection
});
