/**
 * loading-page.mjs — shown at once while the Dashboard is put together (it reads every venue).
 * The browser keeps this page, still animating, until the next one arrives.
 */
export const loadingPage = next => `<!doctype html><html><head><meta charset="utf-8"><title>Dashboard — AgentSignal Trader</title>
<style>
  html,body{height:100%;margin:0;background:#0a0a0a;color:rgba(255,255,255,0.45);font:13px -apple-system,BlinkMacSystemFont,sans-serif}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1.1rem}
  img{width:64px;height:64px;border-radius:14px;animation:pulse 1.4s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:.45;transform:scale(.92)}50%{opacity:1;transform:scale(1.04)}}
  @media (prefers-reduced-motion:reduce){img{animation:none}}
</style></head><body>
<img src="/public/logo.png" alt="AgentSignal"><div role="status">Reading your accounts…</div>
<script>requestAnimationFrame(() => setTimeout(() => location.replace(${JSON.stringify(next)}), 30));</script>
</body></html>`;
