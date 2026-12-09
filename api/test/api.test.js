// Offline tests: museum APIs are replaced with small fake answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { SOURCES, interleave } from '../src/index.js';

const fake = {
    'openaccess-api.clevelandart.org': { info: { total: 2 }, data: [
        { title: 'Owl', url: 'https://cma/1', creation_date: '1800', creators: [{ description: 'Hokusai (Japanese)' }], images: { web: { url: 'https://img/1s' }, print: { url: 'https://img/1l' } } },
        { title: 'No picture', url: 'https://cma/2', images: {} }] },
    'images-api.nasa.gov': { collection: { metadata: { total_hits: 1 }, items: [
        { links: [{ href: 'https://nasa/a~thumb.jpg' }], data: [{ title: 'Moon', nasa_id: 'x 1', date_created: '1969-07-20T00:00:00Z' }] }] } },
    'www.digitalcommonwealth.org': { meta: { pages: { total_count: 5 } }, data: [
        { id: 'abc', attributes: { exemplary_image_ssi: 'img1', title_info_primary_tsi: 'Boston', date_tsim: ['1900'] } }] }
};
globalThis.fetch = async (url) => {
    const host = new URL(typeof url === 'string' ? url : url.url).hostname;
    if (!fake[host]) return new Response('nope', { status: 500 });
    return new Response(JSON.stringify(fake[host]), { headers: { 'Content-Type': 'application/json' } });
};
const ctx = { waitUntil() {} };
const call = async (path) => {
    const r = await worker.fetch(new Request('https://api.test' + path), {}, ctx);
    return { status: r.status, body: await r.json(), headers: r.headers };
};

test('every collection has a unique id and a search link', () => {
    const ids = SOURCES.map(s => s.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const s of SOURCES) assert.match(s.url, /^https:\/\//);
});

test('/search combines collections and keeps errors separate', async () => {
    const { status, body, headers } = await call('/search?q=owl&sources=cleveland,nasa,digitalcommonwealth,met,artvee&limit=5');
    assert.equal(status, 200);
    assert.equal(headers.get('Access-Control-Allow-Origin'), '*');
    assert.deepEqual(body.items.map(i => i.source), ['cleveland', 'nasa', 'digitalcommonwealth']);
    const cma = body.items[0];
    assert.equal(cma.artist, 'Hokusai');
    assert.equal(cma.full, 'https://img/1l');
    assert.equal(body.items[1].full, 'https://nasa/a~medium.jpg');
    assert.equal(body.items[1].link, 'https://images.nasa.gov/details/x%201');
    const by = Object.fromEntries(body.sources.map(s => [s.id, s]));
    assert.equal(by.cleveland.total, 2);
    assert.equal(by.met.status, 'error');
    assert.equal(by.artvee.status, 'link-only');
    assert.match(by.artvee.searchUrl, /artvee\.com.*owl/);
});

test('bad requests get clear messages', async () => {
    assert.equal((await call('/search')).status, 400);
    assert.equal((await call('/search?q=owl&sources=nope')).status, 400);
    assert.equal((await call('/source/nope?q=owl')).status, 404);
    assert.equal((await call('/elsewhere')).status, 404);
});

test('/source and /sources work', async () => {
    const one = await call('/source/nasa?q=moon');
    assert.equal(one.body.status, 'ok');
    assert.equal(one.body.items[0].title, 'Moon');
    const list = await call('/sources');
    assert.equal(list.body.count, SOURCES.length);
});

test('interleave mixes collections', () => {
    assert.deepEqual(interleave([[1, 2, 3], ['a'], [9, 8]]), [1, 'a', 9, 2, 8, 3]);
});

test('Openverse uses a sign-in token when the secrets are set', async () => {
    const seen = [];
    const old = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const u = typeof url === 'string' ? url : url.url;
        seen.push({ u, auth: init.headers && init.headers.Authorization });
        if (u.includes('/auth_tokens/token/')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 43200 }));
        return new Response(JSON.stringify({ result_count: 1, results: [{ title: 'Owl', thumbnail: 'https://t', url: 'https://f', foreign_landing_url: 'https://l' }] }));
    };
    try {
        const r = await worker.fetch(new Request('https://api.test/source/openverse?q=owl'),
            { OPENVERSE_CLIENT_ID: 'id', OPENVERSE_CLIENT_SECRET: 'secret' }, ctx);
        const body = await r.json();
        assert.equal(body.status, 'ok');
        assert.equal(body.auth, 'signed in');
        assert.equal(seen.find(x => x.u.includes('/images/')).auth, 'Bearer tok');
    } finally { globalThis.fetch = old; }
});
