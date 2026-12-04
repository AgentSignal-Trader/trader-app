/**
 * onboarding.mjs — the setup steps shown on the Dashboard until they are done.
 * `steps` is pure: it is told what exists.
 */
export function steps({ wallets = 0, exchanges = 0, agentKey = false, alchemyKey = false, strategies = 0 }) {
  return [
    { id: "wallet", done: wallets > 0, title: "Add a wallet", text: "Add a key wallet or a vault share, or just watch an address.", href: "/settings#hl" },
    { id: "exchange", done: exchanges > 0, title: "Connect an exchange", text: "Coinbase, Kraken, Schwab, Crypto.com or Alpaca. Skip if you only trade on chain.", href: "/settings#coinbase" },
    { id: "alchemy", done: alchemyKey, title: "Add an Alchemy key", text: "Needed to read what your wallets hold.", href: "/settings#alchemy" },
    { id: "agentsignal", done: agentKey, title: "Connect agentsignal.app", text: "Add your API key to use your account and plan.", href: "/settings#agentsignal" },
    { id: "strategy", done: strategies > 0, title: "Add a strategy", text: "Nothing trades until you add one and activate it.", href: "/add-strategy" },
  ];
}

/** The card, or "" once there is somewhere with money, both keys are set and a strategy exists. */
export function renderOnboarding(list) {
  const done = Object.fromEntries(list.map(s => [s.id, s.done]));
  if ((done.wallet || done.exchange) && done.alchemy && done.agentsignal && done.strategy) return "";
  const nothing = !done.wallet && !done.exchange;
  const rows = list.map((s, i) => `<a href="${s.href}" style="display:flex;gap:0.8rem;align-items:center;padding:0.65rem 0;border-top:1px solid rgba(255,255,255,0.07);text-decoration:none;color:inherit">
      <span style="flex:none;width:1.5rem;height:1.5rem;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:0.75rem;font-weight:700;${s.done ? "background:rgba(74,222,128,0.15);color:#4ade80" : "background:rgba(168,241,247,0.12);color:#A8F1F7"}">${s.done ? "✓" : i + 1}</span>
      <span style="flex:1"><strong style="font-size:0.85rem;${s.done ? "color:rgba(255,255,255,0.4)" : ""}">${s.title}</strong><br><span style="font-size:0.75rem;color:rgba(255,255,255,0.45)">${s.text}</span></span>
      <span style="color:#A8F1F7;font-size:0.75rem">${s.done ? "" : "Set up →"}</span></a>`).join("");
  return `<div class="card" id="onboarding" style="margin-bottom:1.5rem">
    <div style="display:flex;justify-content:space-between;align-items:baseline;gap:1rem;margin-bottom:0.6rem">
      <div style="font-weight:600">${nothing ? "Welcome. Let's set up your trader" : "Finish setting up"} <span style="color:rgba(255,255,255,0.4);font-weight:400;font-size:0.78rem">${list.filter(s => s.done).length} of ${list.length}</span></div>
      ${nothing ? "" : `<button type="button" class="btn" style="border:1px solid rgba(255,255,255,0.18);color:rgba(255,255,255,0.6)" onclick="localStorage.setItem('onboardingHidden','1');document.getElementById('onboarding').remove()">Hide</button>`}
    </div>${rows}</div>
  ${nothing ? "" : "<script>if (localStorage.getItem('onboardingHidden')) document.getElementById('onboarding').remove();</script>"}`;
}
