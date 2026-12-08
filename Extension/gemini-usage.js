// Fixed Gemini usage endpoint shared by the service worker and usage-page
// content script. Never return session tokens or raw page content to callers.
(function (root) {
    const RPC = 'jSf9Qc';
    function parseUsage(inner) {
        const entries = Array.isArray(inner) && Array.isArray(inner[1]) ? inner[1] : [];
        const out = {};
        for (const e of entries) {
            if (!Array.isArray(e) || typeof e[1] !== 'number' || !Number.isFinite(e[1]) || e[1] < 0) continue;
            const resetSec = e[3]?.[0]?.[0];
            const date = typeof resetSec === 'number' ? new Date(resetSec * 1000) : null;
            const slot = { pct: Math.max(0, Math.round(e[1] * 100)), resetIso: date && Number.isFinite(date.getTime()) ? date.toISOString() : null };
            if (e[2] === 1) out.session = slot;
            else if (e[2] === 2) out.weekly = slot;
        }
        return out.session || out.weekly ? out : null;
    }
    function complete(usage) {
        return ['session', 'weekly'].every(k => Number.isFinite(usage?.[k]?.pct) && usage[k].pct >= 0);
    }
    function isDefaultUsageUrl(value) {
        try {
            const url = new URL(value);
            return url.origin === 'https://gemini.google.com' && /^\/(?:u\/0\/)?usage\/?$/.test(url.pathname)
                && (!url.searchParams.has('authuser') || url.searchParams.get('authuser') === '0');
        } catch { return false; }
    }
    function extractTokens(html) {
        const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
        if (!at) return null;
        return { at, bl: html.match(/"cfb2h":"([^"]+)"/)?.[1] || '', sid: html.match(/"FdrFJe":"([^"]+)"/)?.[1] || '' };
    }
    async function request(fetcher, tokens) {
        const reqid = Math.floor(Math.random() * 1e6);
        const url = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=' + RPC
            + '&source-path=%2Fusage&bl=' + encodeURIComponent(tokens.bl)
            + '&f.sid=' + encodeURIComponent(tokens.sid) + '&hl=en&_reqid=' + reqid + '&rt=c';
        const body = 'f.req=' + encodeURIComponent(JSON.stringify([[[RPC, '[]', null, 'generic']]]))
            + '&at=' + encodeURIComponent(tokens.at) + '&';
        const res = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body, credentials: 'include' });
        if (!res.ok) return { status: res.status, usage: null };
        for (const line of (await res.text()).split('\n')) {
            if (!line.trim().startsWith('[')) continue;
            try {
                for (const row of JSON.parse(line.trim())) {
                    if (Array.isArray(row) && row[0] === 'wrb.fr' && row[1] === RPC && row[2]) {
                        const usage = parseUsage(JSON.parse(row[2]));
                        if (complete(usage)) return { status: 200, usage };
                    }
                }
            } catch {}
        }
        return { status: 200, usage: null };
    }
    root.PrismGeminiUsage = { rpcId: RPC, parseUsage, complete, extractTokens, request, isDefaultUsageUrl };
})(globalThis);
