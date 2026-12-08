const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const bg = read('Extension/background.js');
const content = read('Extension/gemini-content.js');
const section = (src, from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert(a >= 0 && b > a);
    return src.slice(a, b);
};
function planContext(elements) {
    let i = 0;
    const c = vm.createContext({
        document: {body: {}, createTreeWalker: () => ({nextNode: () => elements[i++] || null})},
        NodeFilter: {SHOW_ELEMENT: 1, FILTER_REJECT: 2, FILTER_ACCEPT: 1},
        SKIP: '', topBarLimit: () => 100, inTopBar: e => e.top !== false
    });
    vm.runInContext(section(content, 'function parsePlanLabel(', '    let lastReportedPlan'), c);
    return c;
}
const element = (text, options = {}) => ({
    textContent: text, children: options.children || [], top: options.top,
    getAttribute: k => options[k] || null
});
test('absent badge is unknown, not Free; explicit badge and aria label work', () => {
    assert.equal(planContext([element('Gemini'), element('Pro', {top:false})]).detectPlan(), null);
    assert.equal(planContext([element('Google AI Pro')]).detectPlan(), 'Pro');
    assert.equal(planContext([element('', {'aria-label':'Google AI Ultra', children:[{}]})]).detectPlan(), 'Ultra');
    assert.equal(planContext([element('Free plan')]).detectPlan(), 'Free');
    assert.equal(planContext([element('Try Pro')]).detectPlan(), null);
});
function setup({ responses = [], store = {}, tokens = {}, signedIn = true, pageReply = null, tabs = [], collectionEnabled = true } = {}) {
    let calls = 0, refreshes = 0, pageCalls = 0, creates = 0, removals = 0;
    const c = vm.createContext({
        Date, Math, Number, URL, encodeURIComponent, setTimeout: (fn, ms) => ms < 2000 ? setTimeout(fn, 0) : 123, clearTimeout: () => {}, log: () => {},
        isServiceEnabled: async () => collectionEnabled,
        wholePercent: n => Math.round(n),
        formatReset: iso => iso || '',
        isTransientStatus: status => status === 429 || status >= 500,
        chrome: { cookies: { get: async () => signedIn ? {} : null },
        tabs: {
            query: async () => tabs,
            sendMessage: async () => { pageCalls++; return pageReply || {status:0,usage:null}; },
            create: async () => { creates++; return {id:99}; },
            get: async () => ({id:99, active:false, status:'complete', url:'https://gemini.google.com/usage'}),
            remove: async () => { removals++; }
        }, storage: { local: {
            get: async keys => Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k => [k,store[k]])),
            set: async values => Object.assign(store,values),
            remove: async keys => (Array.isArray(keys)?keys:[keys]).forEach(k => delete store[k])
        }}},
        tokenStub: async fresh => { if(fresh) refreshes++; return fresh && tokens.noRefresh ? null : {fetchedNow:false}; },
        rpcStub: async () => { calls++; const value=responses.shift(); if(value instanceof Error) throw value; return value || {status:200,usage:null}; },
        noop: async () => {}
    });
    vm.runInContext(read('Extension/gemini-usage.js'), c);
    vm.runInContext(section(bg,'const CONSUMER_SNAPSHOT_KEYS', '// ---- Service fetchers ----') +
        section(bg,'const GEMINI_USAGE_RPC', '// ---- Plan-change detection ----') +
        '\ngetGeminiTokens=tokenStub; callGeminiUsageRpc=rpcStub; clearGeminiFailure=noop; recordGeminiFailure=noop;', c);
    return {c,store,calls:()=>calls,refreshes:()=>refreshes,pageCalls:()=>pageCalls,creates:()=>creates,removals:()=>removals};
}
function snapshot(age=60000, reset=600000) {
    return {plan:'Pro', cachedAt:Date.now()-age, session:{pct:9,resetIso:new Date(Date.now()+reset).toISOString()},
        weekly:{pct:3,resetIso:new Date(Date.now()+86400000).toISOString()}};
}
test('empty and malformed payloads are not successful; real zero is valid', () => {
    const {c}=setup();
    assert.equal(c.parseGeminiUsage([0,[]]),null);
    assert.equal(c.parseGeminiUsage([0,[[1,null,1]]]),null);
    assert.equal(c.parseGeminiUsage([0,[[1,0,1]]]).session.pct,0);
});
test('HTTP 200 empty retries then reuses original snapshot as stale', async () => {
    const saved=snapshot();
    const {c,store,calls,refreshes}=setup({responses:[{status:200,usage:{}},{status:200,usage:null}],store:{geminiLastGood:saved,geminiPlanOverride:'Pro'}});
    const result=await c.fetchGemini();
    assert.equal(calls(),2); assert.equal(refreshes(),1);
    assert.equal(result.HasUsageData,1); assert.equal(result.SessionPercent,9); assert.equal(result.WeeklyPercent,3);
    assert.equal(result.Stale,1); assert(result.AgeSeconds>=59);
    assert.equal(store.geminiLastGood.cachedAt,saved.cachedAt);
    assert.equal(result.PlanName,'Pro');
});
test('empty during token refresh backoff keeps cache; recovery replaces cache',async()=>{
    const saved=snapshot();
    const {c}=setup({tokens:{noRefresh:true},store:{geminiLastGood:saved},responses:[{status:200,usage:null},{status:200,usage:{session:{pct:0},weekly:{pct:4}}}]});
    assert.equal((await c.fetchGemini()).Stale,1);
    const live=await c.fetchGemini();
    assert.equal(live.SessionPercent,0);assert.equal(live.WeeklyPercent,4);assert.equal(live.Stale,undefined);
});
test('expired, reset, absent or authentication-failed cache must not be shown', async()=>{
    for (const saved of [snapshot(61*60000),snapshot(60000,-1000),undefined]) {
        const {c}=setup({store:{geminiLastGood:saved}});
        assert.equal((await c.fetchGemini()).HasUsageData,0);
    }
    const {c}=setup({store:{geminiLastGood:snapshot()},responses:[{status:401,usage:null},{status:403,usage:null}]});
    assert.equal((await c.fetchGemini()).HasUsageData,0);
});
test('logout clears snapshot and automatic detection; old inferred Free ignored', async()=>{
    const {c,store}=setup({signedIn:false,store:{geminiLastGood:snapshot(),geminiPlanName:'Pro'}});
    assert.equal((await c.fetchGemini()).Connected,0);
    assert.equal(store.geminiLastGood,undefined);assert.equal(store.geminiPlanName,undefined);
    for(const [data,expected] of [[{geminiPlanName:'Free'},'Unknown'],[{geminiPlanName:'Free',geminiPlanDetectedExplicitly:true},'Free'],[{geminiPlanName:'Free',geminiPlanOverride:'Pro'},'Pro']]) {
        const {c}=setup({store:data});
        assert.equal((await c.fetchGemini()).PlanName,expected);
    }
});

test('healthy 3-minute cadence preserves collection epoch; manual refresh bypasses it',async()=>{
    const saved=snapshot(60000);
    const {c,calls,store}=setup({store:{geminiLastGood:saved},responses:[{status:200,usage:{session:{pct:7},weekly:{pct:4}}}]});
    const reused=await c.fetchGemini(false);
    assert.equal(calls(),0); assert.equal(reused.UsageUpdatedEpoch,Math.floor(saved.cachedAt/1000));
    assert.equal(reused.Stale,undefined); assert.equal(store.geminiLastGood.cachedAt,saved.cachedAt);
    const live=await c.fetchGemini(true);
    assert.equal(calls(),1); assert.equal(live.SessionPercent,7);
});
test('network failure retries once then page recovery; cooldown prevents another tab',async()=>{
    const {c,calls,pageCalls,creates,removals,store}=setup({responses:[new TypeError('Failed to fetch'),new TypeError('Failed to fetch')],pageReply:{status:200,usage:{session:{pct:6},weekly:{pct:2}}}});
    const live=await c.fetchGemini();
    assert.equal(calls(),2);assert.equal(pageCalls(),1);assert.equal(creates(),1);assert.equal(removals(),1);
    assert.equal(live.SessionPercent,6);assert.equal(live.Stale,undefined);
    assert.equal(store.geminiLastPollFailed,false);
    await c.fetchGemini(true);
    assert.equal(creates(),1);
});
test('existing default account Usage tab is preferred; other account ignored',async()=>{
    const {c,creates,pageCalls}=setup({tabs:[{id:1,url:'https://gemini.google.com/u/1/usage'},{id:2,url:'https://gemini.google.com/usage'}],pageReply:{status:200,usage:{session:{pct:3},weekly:{pct:1}}}});
    assert.equal((await c.fetchGemini()).SessionPercent,3);
    assert.equal(creates(),0);assert.equal(pageCalls(),1);
    assert.equal(c.PrismGeminiUsage.isDefaultUsageUrl('https://gemini.google.com/usage?authuser=1'),false);
    assert.equal(c.PrismGeminiUsage.isDefaultUsageUrl('https://gemini.google.com/u/0/usage'),true);
});
test('60-minute Gemini cache, expired cache reason and last-success timestamp',async()=>{
    const saved=snapshot(40*60000);
    const {c,store}=setup({store:{geminiLastGood:saved},responses:[{status:429,usage:null}]});
    const cached=await c.fetchGemini();
    assert.equal(cached.Stale,1);assert.equal(cached.AgeSeconds,2400);assert.equal(cached.UsageError,'HTTP 429');
    assert.equal(cached.UsageUpdatedEpoch,Math.floor(saved.cachedAt/1000));
    assert.equal(store.geminiLastGood.cachedAt,saved.cachedAt);
    const expired=snapshot(61*60000);
    const other=setup({store:{geminiLastGood:expired},responses:[{status:429,usage:null}]});
    const missing=await other.c.fetchGemini();
    assert.equal(missing.HasUsageData,0);assert.equal(missing.UsageError,'HTTP 429');
    assert.equal(missing.UsageUpdatedEpoch,Math.floor(expired.cachedAt/1000));assert.equal(other.creates(),0);
});
test('rate limit and authorization failure never open recovery tab; collection off prevents recovery',async()=>{
    for(const status of [401,403,429,503]){
        const {c,creates}=setup({responses:[{status,usage:null},{status,usage:null}]});
        await c.fetchGemini();assert.equal(creates(),0);
    }
    const {c,creates}=setup({collectionEnabled:false});
    assert.equal(await c.tryGeminiPageRecovery(),null);assert.equal(creates(),0);
});
test('incomplete response does not fabricate a zero-valued second quota',async()=>{
    const {c}=setup({responses:[{status:200,usage:{session:{pct:0}}},{status:200,usage:{session:{pct:0}}}]});
    assert.equal((await c.fetchGemini()).HasUsageData,0);
});
test('shared transport extracts complete response and excludes session values from reply',async()=>{
    const {c}=setup();
    const inner=[0,[[1,0,1,[[1797000000]]],[2,0.03,2,[[1797100000]]]]];
    const envelope=JSON.stringify([['wrb.fr','jSf9Qc',JSON.stringify(inner)]]);
    const reply=await c.PrismGeminiUsage.request(async()=>({ok:true,text:async()=>envelope}),{at:'test',bl:'test',sid:'test'});
    assert.equal(reply.usage.session.pct,0);assert.equal(reply.usage.weekly.pct,3);
    assert.equal(Object.keys(reply).sort().join(','),'status,usage');
});
