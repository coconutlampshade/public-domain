// Public Domain Image Search API (a Cloudflare Worker).
//
// One web address that searches many museum and library collections at once and
// returns a single combined JSON answer, so other apps can use the same search as
// https://coconutlampshade.github.io/public-domain/pd-search.html
//
//   GET /search?q=owl                      -> pictures from every collection
//   GET /search?q=owl&sources=met,nasa     -> only those collections
//   GET /search?q=owl&limit=8              -> at most 8 pictures per collection (1-40, default 16)
//   GET /sources                           -> list of collections and their ids
//   GET /source/met?q=owl                  -> one collection only
//
// Every picture looks like:
//   { source, sourceName, title, artist, date, thumb, full, link, via }
//
// The per-collection code below is the same as the "preview" code in pd-search.html.
// Running it on a server also unlocks Digital Commonwealth, which browsers can't read.

const DEFAULT_LIMIT = 16;
const MAX_LIMIT = 40;
const UPSTREAM_TIMEOUT_MS = 9000;
const CACHE_SECONDS = 3600;
// Smithsonian key from api.data.gov. It is already public in pd-search.html.
// To use a different one, add a secret called SI_API_KEY in Cloudflare.
const DEFAULT_SI_API_KEY = 'gMcWGcLTLfMGNMcwgGHLCCPwfdHpzTfMq7bQjz9T';
const USER_AGENT = 'PublicDomainImageSearch/1.0 (+https://coconutlampshade.github.io/public-domain/pd-search.html)';

// ---------- small helpers ----------

async function fetchJson(url, init = {}) {
    const { timeout = UPSTREAM_TIMEOUT_MS, ...rest } = init;
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(rest.headers || {}) };
    const r = await fetch(url, { ...rest, headers, signal: AbortSignal.timeout(timeout) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
}
const stripTags = (s) => String(s || '').replace(/<[^>]*>/g, '').trim();
const first = (v) => (Array.isArray(v) ? v[0] : v);

// Openverse sign-in. The client id and secret live in Cloudflare as secrets named
// OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET (never in this file). Tokens last about 12 hours.
let openverseCache = null;
let openverseAuthNote = 'not signed in: no secrets set';
async function openverseToken(env) {
    if (!env || !env.OPENVERSE_CLIENT_ID || !env.OPENVERSE_CLIENT_SECRET) { openverseAuthNote = 'not signed in: no secrets set'; return null; }
    if (openverseCache && openverseCache.expires > Date.now()) return openverseCache.token;
    try {
        const body = new URLSearchParams({
            grant_type: 'client_credentials', client_id: env.OPENVERSE_CLIENT_ID, client_secret: env.OPENVERSE_CLIENT_SECRET
        });
        const d = await fetchJson('https://api.openverse.org/v1/auth_tokens/token/', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString()
        });
        if (!d.access_token) { openverseAuthNote = 'not signed in: no token in answer'; return null; }
        openverseAuthNote = 'signed in';
        openverseCache = { token: d.access_token, expires: Date.now() + Math.max(60, (d.expires_in || 3600) - 300) * 1000 };
        return d.access_token;
    } catch (e) {
        openverseAuthNote = 'not signed in: token request failed (' + ((e && e.message) || e) + ')';
        return null; // fall back to searching without a key
    }
}

// ---------- collections ----------
// Each preview(term, opts) returns { total, items: [{thumb, full, title, artist, date, link, via}] }.
// opts.limit = how many pictures to return. opts.budget = 'full' when this collection runs on its
// own (it may make many requests), or 'shared' when all collections share one request budget.

const SOURCES = [
    {
        id: 'pdia', name: 'Public Domain Image Archive', categories: ['art', 'photos', 'history'],
        url: 'https://pdimagearchive.org/search/?q='
    },
    {
        id: 'smithsonian', name: 'Smithsonian Open Access', categories: ['art', 'history', 'science'],
        url: 'https://www.si.edu/search?edan_q=', params: '&edan_fq%5B0%5D=media_usage%3ACC0',
        preview: async (term, { limit, env }) => {
            const key = (env && env.SI_API_KEY) || DEFAULT_SI_API_KEY;
            const q = term + ' AND online_media_type:"Images" AND media_usage:"CC0"';
            const d = await fetchJson('https://api.si.edu/openaccess/api/v1.0/search?rows=' + limit + '&api_key=' + key + '&q=' + encodeURIComponent(q));
            const rows = (d.response && d.response.rows) || [];
            return {
                total: d.response && d.response.rowCount,
                items: rows.map(row => {
                    const c = row.content || {}, dnr = c.descriptiveNonRepeating || {};
                    const media = dnr.online_media && dnr.online_media.media && dnr.online_media.media.find(m => m.type === 'Images' && m.thumbnail);
                    if (!media) return null;
                    const names = (c.freetext && c.freetext.name) || [];
                    const dates = (c.freetext && c.freetext.date) || [];
                    return {
                        thumb: media.thumbnail + '&max=400', full: media.thumbnail + '&max=1600',
                        title: row.title, artist: names[0] && names[0].content, date: dates[0] && dates[0].content,
                        via: dnr.data_source, link: dnr.record_link || dnr.guid || media.guid
                    };
                }).filter(Boolean)
            };
        }
    },
    {
        id: 'getty', name: 'Getty Museum Collection', categories: ['art', 'history'],
        url: 'https://www.getty.edu/art/collection/search?q=', params: '&open_content=true',
        // Getty's open data (SPARQL): objects whose title contains the word, then one lookup per picture.
        preview: async (term, { limit, budget }) => {
            const n = budget === 'shared' ? Math.min(limit, 8) : limit;
            const safe = term.replace(/[\\"]/g, '').replace(/[.*+?^${}()|[\]]/g, '\\\\$&');
            const query = `PREFIX crm: <http://www.cidoc-crm.org/cidoc-crm/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?o (SAMPLE(?label) AS ?title) (SAMPLE(?rep) AS ?img) WHERE {
  ?o a crm:E22_Human-Made_Object ; rdfs:label ?label ; crm:P138i_has_representation ?rep .
  FILTER(REGEX(?label, "\\\\b${safe}", "i"))
} GROUP BY ?o LIMIT ${n + 4}`;
            const d = await fetchJson('https://data.getty.edu/museum/collection/sparql', {
                method: 'POST', timeout: 25000, // Getty's word search is slow (often 15-20 seconds)
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json' },
                body: 'query=' + encodeURIComponent(query)
            });
            const rows = (d.results || {}).bindings || [];
            const items = await Promise.all(rows.slice(0, n + 4).map(async b => {
                const img = b.img.value;
                const item = {
                    thumb: img.replace('/full/full/', '/full/!400,400/'), full: img.replace('/full/full/', '/full/!1600,1600/'),
                    title: b.title.value.replace(/\s*\([^()]*\d[^()]*\)\s*$/, ''), link: b.o.value
                };
                try {
                    const o = await fetchJson(b.o.value, { headers: { Accept: 'application/ld+json' } });
                    const rights = (o.referred_to_by || []).map(x => x.content).join(' ');
                    if (/©|all rights/i.test(rights)) return null; // still under copyright
                    const home = (o.subject_of || []).find(s => s.id && s.id.includes('getty.edu/art/collection/object/'));
                    if (home) item.link = home.id;
                    const p = o.produced_by || {};
                    item.artist = (p.carried_out_by || []).map(c => c._label).filter(x => x && x !== 'Unknown')[0];
                    item.date = p.timespan && p.timespan._label;
                } catch (e) { /* keep the basic item */ }
                return item;
            }));
            return { total: null, items: items.filter(Boolean).slice(0, n) };
        }
    },
    {
        id: 'artvee', name: 'Artvee', categories: ['art'],
        url: 'https://artvee.com/main/?s='
    },
    {
        id: 'met', name: 'Metropolitan Museum of Art', categories: ['art', 'history'],
        url: 'https://www.metmuseum.org/art/collection/search?searchField=All&showOnly=openAccess&sortBy=relevance&q=',
        preview: async (term, { limit, budget }) => {
            // The Met retired /v1/search on 2026-10-01; /v1.1/search is the replacement. One lookup per object.
            const lookups = budget === 'shared' ? 10 : Math.min(limit + 8, 40);
            const s = await fetchJson('https://collectionapi.metmuseum.org/public/collection/v1.1/search?hasImages=true&limit=' + lookups + '&q=' + encodeURIComponent(term));
            const ids = (s.objectIDs || []).slice(0, lookups);
            const objs = await Promise.all(ids.map(id =>
                fetchJson('https://collectionapi.metmuseum.org/public/collection/v1/objects/' + id).catch(() => null)));
            return {
                total: s.total || 0,
                items: objs.filter(o => o && o.isPublicDomain && o.primaryImageSmall).slice(0, limit).map(o => ({
                    thumb: o.primaryImageSmall, full: o.primaryImage || o.primaryImageSmall, title: o.title,
                    artist: o.artistDisplayName || o.culture, date: o.objectDate, link: o.objectURL
                }))
            };
        }
    },
    {
        id: 'loc', name: 'Library of Congress', categories: ['photos', 'history'],
        url: 'https://www.loc.gov/pictures/search/?q=', params: '&st=gallery',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://www.loc.gov/pictures/search/?fo=json&c=' + limit * 2 + '&q=' + encodeURIComponent(term));
            const fix = u => u && (u.startsWith('//') ? 'https:' + u : u);
            return {
                total: d.search && d.search.hits,
                items: (d.results || []).filter(r => r.image && r.image.thumb && !/notdigitized|200x200px\.gif/i.test(r.image.thumb))
                    .slice(0, limit).map(r => ({
                        thumb: fix(r.image.thumb), full: fix(r.image.full || r.image.thumb),
                        title: r.title, artist: r.creator, date: r.created_published_date,
                        link: fix(r.links && r.links.item)
                    }))
            };
        }
    },
    {
        id: 'rijks', name: 'Rijksmuseum', categories: ['art', 'history'],
        url: 'https://www.rijksmuseum.nl/en/collection/search?query=', params: '&imgonly=True&p=1&ps=12',
        // Rijksmuseum's open Linked Art data: search gives object ids, then object -> picture -> image file (3 lookups each).
        preview: async (term, { limit, budget }) => {
            const n = budget === 'shared' ? Math.min(limit, 4) : Math.min(limit, 12);
            const H = { headers: { Accept: 'application/ld+json' } };
            const searches = ['title', 'description'].map(f =>
                fetchJson('https://data.rijksmuseum.nl/search/collection?imageAvailable=true&' + f + '=' + encodeURIComponent(term), H).catch(() => null));
            const pages = (await Promise.all(searches)).filter(Boolean);
            const ids = [...new Set(pages.flatMap(p => (p.orderedItems || []).map(o => o.id)))].slice(0, n);
            const total = Math.max(0, ...pages.map(p => (p.partOf && p.partOf.totalItems) || 0));
            const items = await Promise.all(ids.map(async id => {
                try {
                    const o = await fetchJson(id, H);
                    const visual = o.shows && o.shows[0] && await fetchJson(o.shows[0].id, H);
                    const digital = visual && visual.digitally_shown_by && visual.digitally_shown_by[0] && await fetchJson(visual.digitally_shown_by[0].id, H);
                    const ap = digital && digital.access_point && digital.access_point[0] && digital.access_point[0].id;
                    if (!ap) return null;
                    const names = (o.identified_by || []).filter(x => x.type === 'Name');
                    const en = names.find(x => (x.language || []).some(l => /300388277/.test(l.id))) || names[0];
                    const ts = o.produced_by && o.produced_by.timespan && o.produced_by.timespan.identified_by;
                    const page = (o.subject_of || []).find(s => s.id && /rijksmuseum\.nl\/(en|nl)\/collect/.test(s.id));
                    return {
                        thumb: ap.replace('/full/max/', '/full/400,/'), full: ap.replace('/full/max/', '/full/1600,/'),
                        title: en && en.content, date: ts && ts[0] && ts[0].content, link: page ? page.id : id
                    };
                } catch (e) { return null; }
            }));
            return { total, items: items.filter(Boolean) };
        }
    },
    {
        id: 'digitalcommonwealth', name: 'Digital Commonwealth', categories: ['photos', 'history'],
        url: 'https://www.digitalcommonwealth.org/search?f%5Breuse_allowed_ssi%5D%5B%5D=creative+commons&q=',
        // Browsers can't read this (no CORS header), but a server can.
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://www.digitalcommonwealth.org/search.json?f%5Breuse_allowed_ssi%5D%5B%5D=creative+commons&per_page=' + limit + '&q=' + encodeURIComponent(term));
            return {
                total: d.meta && d.meta.pages && d.meta.pages.total_count,
                items: (d.data || []).filter(x => x.attributes && x.attributes.exemplary_image_ssi).slice(0, limit).map(x => ({
                    thumb: 'https://iiif.digitalcommonwealth.org/iiif/2/' + x.attributes.exemplary_image_ssi + '/full/400,/0/default.jpg',
                    full: 'https://iiif.digitalcommonwealth.org/iiif/2/' + x.attributes.exemplary_image_ssi + '/full/1200,/0/default.jpg',
                    title: first(x.attributes.title_info_primary_tsi),
                    date: x.attributes.date_tsim && x.attributes.date_tsim[0],
                    link: 'https://www.digitalcommonwealth.org/search/' + x.id
                }))
            };
        }
    },
    {
        id: 'nypl', name: 'NYPL Digital Collections', categories: ['photos', 'history'],
        url: 'https://digitalcollections.nypl.org/search/index?utf8=%E2%9C%93&keywords=', params: '&filters%5Brights%5D=pd'
    },
    {
        id: 'paris', name: 'Paris Museums', categories: ['art', 'history'],
        url: 'https://www.parismuseescollections.paris.fr/en/recherche?keywords=', params: '&limit=50&sort=score'
    },
    {
        id: 'walters', name: 'Walters Art Museum', categories: ['art', 'history'],
        url: 'https://art.thewalters.org/search/?q='
    },
    {
        id: 'cleveland', name: 'Cleveland Museum of Art', categories: ['art'],
        url: 'https://www.clevelandart.org/art/collection/search?search=', params: '&cc0=1',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://openaccess-api.clevelandart.org/api/artworks/?cc0=1&has_image=1&limit=' + limit + '&q=' + encodeURIComponent(term));
            return {
                total: d.info && d.info.total,
                items: (d.data || []).filter(a => a.images && a.images.web).map(a => ({
                    thumb: a.images.web.url, full: (a.images.print || a.images.web).url, title: a.title,
                    artist: a.creators && a.creators[0] && a.creators[0].description ? a.creators[0].description.replace(/\s*\(.*$/, '') : a.culture && a.culture[0],
                    date: a.creation_date, link: a.url
                }))
            };
        }
    },
    {
        id: 'artic', name: 'Art Institute Chicago', categories: ['art'],
        url: 'https://www.artic.edu/collection?q=', params: '&is_public_domain=1',
        preview: async (term, { limit }) => {
            // ARTIC pads results with unrelated works scored near 0, so ask for extra and keep only real hits.
            // ARTIC asks apps to name themselves in an AIC-User-Agent header.
            const d = await fetchJson('https://api.artic.edu/api/v1/artworks/search?fields=id,title,image_id,is_public_domain,artist_title,date_display&limit=' + Math.max(40, limit * 2) + '&q=' + encodeURIComponent(term),
                { headers: { 'AIC-User-Agent': USER_AGENT } });
            return {
                total: null,
                items: (d.data || []).filter(a => a._score > 1 && a.is_public_domain && a.image_id).slice(0, limit).map(a => ({
                    thumb: 'https://www.artic.edu/iiif/2/' + a.image_id + '/full/400,/0/default.jpg',
                    full: 'https://www.artic.edu/iiif/2/' + a.image_id + '/full/843,/0/default.jpg',
                    title: a.title, artist: a.artist_title, date: a.date_display,
                    link: 'https://www.artic.edu/artworks/' + a.id
                }))
            };
        }
    },
    {
        id: 'yale', name: 'Yale British Art', categories: ['art'],
        url: 'https://collections.britishart.yale.edu/?q=', params: '&f%5Brights_ss%5D%5B%5D=Free+to+Use'
    },
    {
        id: 'wellcome', name: 'Wellcome Collection', categories: ['science', 'history'],
        url: 'https://wellcomecollection.org/search/works?query=', params: '&workType=k%2Cl&production.dates.to=1929&availabilities=online',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://api.wellcomecollection.org/catalogue/v2/works?items.locations.locationType=iiif-image&workType=k,l&include=contributors,production&pageSize=' + limit + '&query=' + encodeURIComponent(term));
            return {
                total: d.totalResults,
                items: (d.results || []).filter(w => w.thumbnail && w.thumbnail.url).map(w => {
                    const prod = (w.production || [])[0];
                    return {
                        thumb: w.thumbnail.url.replace('/full/300,/', '/full/400,/'),
                        full: w.thumbnail.url.replace('/full/300,/', '/full/1200,/'),
                        title: w.title,
                        artist: w.contributors && w.contributors[0] && w.contributors[0].agent && w.contributors[0].agent.label,
                        date: prod && prod.dates && prod.dates[0] && prod.dates[0].label,
                        link: 'https://wellcomecollection.org/works/' + w.id
                    };
                })
            };
        }
    },
    {
        id: 'internetarchive', name: 'Internet Archive Images', categories: ['photos', 'history', 'art'],
        url: 'https://archive.org/search?query=',
        params: '&and%5B%5D=mediatype%3A%22image%22&and%5B%5D=licenseurl%3A%22http%3A%2F%2Fcreativecommons.org%2Fpublicdomain%2Fmark%2F1.0%2F%22',
        preview: async (term, { limit }) => {
            const q = '(' + term + ') AND mediatype:image AND licenseurl:"http://creativecommons.org/publicdomain/mark/1.0/"';
            const d = await fetchJson('https://archive.org/advancedsearch.php?fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&fl%5B%5D=date&rows=' + limit + '&output=json&q=' + encodeURIComponent(q));
            const docs = (d.response && d.response.docs) || [];
            return {
                total: d.response && d.response.numFound,
                items: docs.map(x => ({
                    thumb: 'https://archive.org/services/img/' + encodeURIComponent(x.identifier),
                    full: 'https://archive.org/download/' + encodeURIComponent(x.identifier) + '/__ia_thumb.jpg',
                    title: first(x.title) || x.identifier, artist: first(x.creator), date: x.date && String(first(x.date)).slice(0, 10),
                    link: 'https://archive.org/details/' + encodeURIComponent(x.identifier)
                }))
            };
        }
    },
    {
        id: 'openverse', name: 'Openverse', categories: ['photos', 'art', 'history'],
        url: 'https://openverse.org/search/image?license=pdm,cc0&q=',
        preview: async (term, { limit, env }) => {
            // Openverse limits apps that aren't signed up, so use our key when Cloudflare has one.
            const token = await openverseToken(env);
            const d = await fetchJson('https://api.openverse.org/v1/images/?license=pdm,cc0&page_size=' + limit + '&q=' + encodeURIComponent(term),
                token ? { headers: { Authorization: 'Bearer ' + token } } : {});
            return {
                total: d.result_count,
                items: (d.results || []).filter(r => r.thumbnail).map(r => ({
                    thumb: r.thumbnail, full: r.url || r.thumbnail, title: r.title, artist: r.creator,
                    via: r.source, link: r.foreign_landing_url
                }))
            };
        }
    },
    {
        id: 'commons', name: 'Wikimedia Commons', categories: ['photos', 'art', 'history', 'science'],
        url: 'https://commons.wikimedia.org/w/index.php?title=Special:MediaSearch&type=image&search=',
        preview: async (term, { limit }) => {
            // haswbstatement:P6216=Q19652 = files tagged "copyright status: public domain"
            const search = term + ' filetype:bitmap haswbstatement:P6216=Q19652';
            const d = await fetchJson('https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=' + limit + '&prop=imageinfo&iiprop=url|extmetadata&iiextmetadatafilter=Artist|DateTimeOriginal&iiurlwidth=400&format=json&gsrsearch=' + encodeURIComponent(search));
            const pages = Object.values((d.query && d.query.pages) || {}).sort((a, b) => a.index - b.index);
            return {
                total: null,
                items: pages.filter(p => p.imageinfo && p.imageinfo[0].thumburl).map(p => {
                    const ii = p.imageinfo[0], em = ii.extmetadata || {};
                    return {
                        thumb: ii.thumburl,
                        full: ii.thumburl.replace(/\/400px-/, '/1200px-'),
                        title: p.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, ''),
                        artist: em.Artist && stripTags(em.Artist.value).slice(0, 80),
                        date: em.DateTimeOriginal && stripTags(em.DateTimeOriginal.value).slice(0, 40),
                        link: ii.descriptionurl
                    };
                })
            };
        }
    },
    {
        id: 'smk', name: 'SMK (National Gallery of Denmark)', categories: ['art'],
        url: 'https://open.smk.dk/en/art?filters=public_domain%3Atrue&q=',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://api.smk.dk/api/v1/art/search/?filters=%5Bpublic_domain%3Atrue%5D&rows=' + limit + '&keys=' + encodeURIComponent(term));
            return {
                total: d.found,
                items: (d.items || []).filter(a => a.has_image && a.image_thumbnail).map(a => ({
                    thumb: a.image_thumbnail, full: a.image_thumbnail,
                    title: (a.titles && a.titles[0] && a.titles[0].title) || a.object_number,
                    artist: a.production && a.production[0] && a.production[0].creator,
                    date: a.production_date && a.production_date[0] && a.production_date[0].period,
                    link: 'https://open.smk.dk/en/artwork/image/' + encodeURIComponent(a.object_number)
                }))
            };
        }
    },
    {
        id: 'mia', name: 'Minneapolis Institute of Art', categories: ['art'],
        url: 'https://collections.artsmia.org/search/',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://search.artsmia.org/' + encodeURIComponent(term) + '?size=' + limit + '&filters=rights_type:%22Public%20Domain%22');
            const hits = (d.hits && d.hits.hits) || [];
            return {
                total: d.hits && d.hits.total && (typeof d.hits.total === 'object' ? d.hits.total.value : d.hits.total),
                items: hits.map(h => h._source).filter(a => a && a.image === 'valid' && a.Cache_Location && a.Primary_RenditionNumber).map(a => {
                    const img = 'https://img.artsmia.org/web_objects_cache/' + a.Cache_Location.replace(/\\/g, '/') + '/' + a.Primary_RenditionNumber.replace(/\.jpg$/i, '_800.jpg');
                    return { thumb: img, full: img, title: a.title, artist: a.artist, date: a.dated, link: 'https://collections.artsmia.org/art/' + a.id };
                })
            };
        }
    },
    {
        id: 'nasa', name: 'NASA Image Library', categories: ['photos', 'science'],
        url: 'https://images.nasa.gov/search?media=image&q=',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://images-api.nasa.gov/search?media_type=image&page_size=' + limit + '&q=' + encodeURIComponent(term));
            const c = d.collection || {};
            return {
                total: c.metadata && c.metadata.total_hits,
                items: (c.items || []).filter(it => it.links && it.links[0] && it.data && it.data[0]).map(it => ({
                    thumb: it.links[0].href, full: it.links[0].href.replace(/~thumb\.jpg$/, '~medium.jpg'),
                    title: it.data[0].title,
                    artist: (it.data[0].photographer || it.data[0].center || '').trim(),
                    date: it.data[0].date_created && it.data[0].date_created.slice(0, 4),
                    link: 'https://images.nasa.gov/details/' + encodeURIComponent(it.data[0].nasa_id)
                }))
            };
        }
    },
    {
        id: 'nga', name: 'National Gallery of Art (Washington)', categories: ['art'],
        url: 'https://www.nga.gov/artwork-search?keywords='
    },
    {
        id: 'gallica', name: 'Gallica (French National Library)', categories: ['art', 'history'],
        url: 'https://gallica.bnf.fr/services/engine/search/sru?operation=searchRetrieve&version=1.2&query=%28gallica%20all%20%22',
        params: '%22%29%20and%20%28dc.type%20all%20%22image%22%29'
    },
    {
        id: 'oldbookillustrations', name: 'Old Book Illustrations', categories: ['art', 'history'],
        url: 'https://www.oldbookillustrations.com/?s='
    },
    {
        id: 'rumsey', name: 'David Rumsey Map Collection', categories: ['history'],
        url: 'https://www.davidrumsey.com/luna/servlet/view/search?q=',
        preview: async (term, { limit }) => {
            const d = await fetchJson('https://www.davidrumsey.com/luna/servlet/as/search?os=0&lc=RUMSEY~8~1&q=' + encodeURIComponent(term), { timeout: 15000 }); // sometimes slow
            const field = (r, name) => {
                const f = (r.fieldValues || []).find(fv => fv && fv[name]);
                return f && f[name] && f[name][0];
            };
            return {
                total: +d.totalResults || null,
                items: (d.results || []).filter(r => r.urlSize2).slice(0, limit).map(r => ({
                    thumb: r.urlSize2, full: r.urlSize3 || r.urlSize2,
                    title: r.displayName, artist: field(r, 'Author'), date: field(r, 'Date'),
                    link: 'https://www.davidrumsey.com/luna/servlet/detail/' + encodeURIComponent(r.id)
                }))
            };
        }
    },
    {
        id: 'archives', name: 'US National Archives', categories: ['photos', 'history'],
        url: 'https://catalog.archives.gov/search?q='
    }
];

const BY_ID = Object.fromEntries(SOURCES.map(s => [s.id, s]));
const searchUrl = (s, term) => s.url + encodeURIComponent(term) + (s.params || '');

// ---------- running one collection ----------

async function runSource(source, term, limit, budget, env) {
    const base = { id: source.id, name: source.name, searchUrl: searchUrl(source, term) };
    if (!source.preview) return { ...base, status: 'link-only', total: null, items: [] };
    try {
        const r = await source.preview(term, { limit, budget, env });
        const items = (r.items || []).slice(0, limit).map(it => clean({
            source: source.id, sourceName: source.name,
            title: it.title ? stripTags(it.title) : null, artist: it.artist || null, date: it.date || null,
            thumb: it.thumb, full: it.full || it.thumb, link: it.link || null, via: it.via || null
        }));
        return { ...base, status: 'ok', total: typeof r.total === 'number' ? r.total : null, items, ...extra(source) };
    } catch (e) {
        return { ...base, status: 'error', error: String((e && e.message) || e), total: null, items: [], ...extra(source) };
    }
}

// Extra details that help explain a collection's answer.
const extra = (source) => (source.id === 'openverse' ? { auth: openverseAuthNote } : {});

function clean(o) {
    for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === '') o[k] = null;
    return o;
}

// Ask this same Worker to run one collection as its own request, so each collection gets its own
// request budget (Cloudflare's free plan allows about 50 outside requests per request).
async function runSourceSeparately(ctx, origin, source, term, limit, env) {
    const self = ctx && ctx.exports && ctx.exports.default;
    if (!self || !source.preview) return runSource(source, term, limit, 'shared', env);
    try {
        const r = await self.fetch(new Request(origin + '/source/' + source.id + '?q=' + encodeURIComponent(term) + '&limit=' + limit));
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const { query, ...result } = await r.json();
        return result;
    } catch (e) {
        return { id: source.id, name: source.name, searchUrl: searchUrl(source, term), status: 'error', error: String((e && e.message) || e), total: null, items: [] };
    }
}

// Mix pictures so one collection doesn't fill the top: 1st of each, then 2nd of each, ...
function interleave(lists) {
    const out = [];
    const max = Math.max(0, ...lists.map(l => l.length));
    for (let i = 0; i < max; i++) for (const l of lists) if (l[i]) out.push(l[i]);
    return out;
}

// ---------- HTTP ----------

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*'
};

function json(data, status = 200, cacheSeconds = 0) {
    return new Response(JSON.stringify(data, null, 2), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': cacheSeconds ? 'public, max-age=' + cacheSeconds : 'no-store',
            ...CORS
        }
    });
}

function readParams(url) {
    const term = (url.searchParams.get('q') || '').trim().slice(0, 200);
    let limit = parseInt(url.searchParams.get('limit') || DEFAULT_LIMIT, 10);
    if (!(limit > 0)) limit = DEFAULT_LIMIT;
    return { term, limit: Math.min(limit, MAX_LIMIT) };
}

function help(origin) {
    return {
        name: 'Public Domain Image Search API',
        about: 'Searches many museum and library collections for public domain pictures and returns one combined list.',
        website: 'https://coconutlampshade.github.io/public-domain/pd-search.html',
        endpoints: {
            [origin + '/search?q=owl']: 'Pictures from every collection, mixed together.',
            [origin + '/search?q=owl&sources=met,nasa&limit=8']: 'Only some collections (ids from /sources), up to 8 pictures each (1-40, default 16).',
            [origin + '/source/met?q=owl']: 'One collection only.',
            [origin + '/sources']: 'List of collections, their ids, and which ones return pictures.'
        },
        picture_fields: ['source', 'sourceName', 'title', 'artist', 'date', 'thumb', 'full', 'link', 'via'],
        note: 'Always check the link before reusing a picture: each collection decides its own rights.'
    };
}

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/') return json(help(origin), 200, CACHE_SECONDS);

    if (path === '/sources') {
        return json({
            count: SOURCES.length,
            sources: SOURCES.map(s => ({
                id: s.id, name: s.name, categories: s.categories,
                returnsPictures: !!s.preview,
                searchUrlExample: searchUrl(s, 'owl')
            }))
        }, 200, CACHE_SECONDS);
    }

    if (path.startsWith('/source/')) {
        const source = BY_ID[path.slice('/source/'.length)];
        if (!source) return json({ error: 'Unknown collection. See /sources for the list.' }, 404);
        const { term, limit } = readParams(url);
        if (!term) return json({ error: 'Add a search word, like ?q=owl' }, 400);
        const r = await runSource(source, term, limit, 'full', env);
        return json({ query: term, ...r }, 200, r.status === 'error' ? 0 : CACHE_SECONDS);
    }

    if (path === '/search') {
        const { term, limit } = readParams(url);
        if (!term) return json({ error: 'Add a search word, like /search?q=owl' }, 400);
        const wanted = (url.searchParams.get('sources') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        const unknown = wanted.filter(id => !BY_ID[id]);
        if (unknown.length) return json({ error: 'Unknown collection id(s): ' + unknown.join(', ') + '. See /sources for the list.' }, 400);
        const chosen = wanted.length ? wanted.map(id => BY_ID[id]) : SOURCES;

        const results = await Promise.all(chosen.map(s => runSourceSeparately(ctx, origin, s, term, limit, env)));
        const items = interleave(results.map(r => r.items || []));
        return json({
            query: term,
            count: items.length,
            items,
            sources: results.map(({ items: list, ...r }) => ({ ...r, count: (list || []).length }))
        }, 200, results.some(r => r.status === 'error') ? 300 : CACHE_SECONDS); // retry sooner if a collection failed
    }

    return json({ error: 'Not found. Try /search?q=owl' }, 404);
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
        if (request.method !== 'GET') return json({ error: 'Use GET' }, 405);

        // Keep answers for an hour so repeat searches are fast and gentle on the museums' servers.
        const cache = typeof caches !== 'undefined' ? caches.default : null;
        const key = new Request(request.url, { method: 'GET' });
        if (cache) {
            const hit = await cache.match(key);
            if (hit) return hit;
        }
        const res = await handle(request, env, ctx);
        if (cache && res.status === 200 && /max-age/.test(res.headers.get('Cache-Control') || '')) {
            ctx.waitUntil(cache.put(key, res.clone()));
        }
        return res;
    }
};

// Exported for tests.
export { SOURCES, interleave, runSource };
