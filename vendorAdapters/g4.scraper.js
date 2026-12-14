const axios = require('axios');
const cheerio = require('cheerio');
const { webProductBaseUrl } = require('./g4.constants');

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 2000;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

const cache = new Map();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function getPage(url) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await axios.get(url, {
                timeout: TIMEOUT_MS,
                headers: { 'User-Agent': USER_AGENT },
                responseType: 'text',
                validateStatus: () => true,
            });
        } catch (err) {
            if (attempt >= 2) throw err;
            await sleep(RETRY_DELAY_MS);
        }
    }
}

function normalizeImageUrl(raw, pageUrl) {
    const s = String(raw || '').trim();
    if (!s) return null;
    let u;
    try {
        u = new URL(s, pageUrl);
    } catch (_) {
        return null;
    }
    return IMAGE_EXT.test(u.pathname) ? u.href : null;
}

function uniq(urls) {
    return [...new Set(urls.filter(Boolean))];
}

function readJsonLdImages($, norm) {
    const out = [];
    $('script[type="application/ld+json"]').each((_, el) => {
        let data;
        try {
            data = JSON.parse($(el).text());
        } catch (_) {
            return;
        }
        const nodes = Array.isArray(data) ? data : (data && Array.isArray(data['@graph']) ? data['@graph'] : [data]);
        for (const node of nodes) {
            if (!node || node['@type'] !== 'Product') continue;
            const images = Array.isArray(node.image) ? node.image : [node.image];
            for (const img of images) out.push(norm(typeof img === 'string' ? img : img && img.url));
        }
    });
    return uniq(out);
}

function parseProductPage(html, pageUrl) {
    const $ = cheerio.load(html);
    const norm = (u) => normalizeImageUrl(u, pageUrl);

    const colors = [];
    $('button.action-color').each((_, el) => {
        const url = norm($(el).attr('data-image'));
        if (!url || colors.some(c => c.url === url)) return;
        colors.push({ title: String($(el).attr('title') || $(el).attr('data-bs-original-title') || '').trim(), url });
    });
    const colorUrls = new Set(colors.map(c => c.url));

    let hero = norm($('#view-image').attr('data-image'));
    const slides = $('#productGallery li.splide__slide')
        .map((_, el) => norm($(el).attr('href') || $(el).find('img').attr('src')))
        .get();
    let gallery = uniq(slides).filter(u => u !== hero && !colorUrls.has(u));

    if (!hero && gallery.length === 0) {
        gallery = readJsonLdImages($, norm).filter(u => !colorUrls.has(u));
    }

    if (!hero && gallery.length === 0 && colors.length === 0) return null;
    return { hero: hero || null, gallery, colors };
}

async function fetchProductImages(model) {
    const url = `${webProductBaseUrl}/${encodeURIComponent(model)}`;
    try {
        const res = await getPage(url);
        if (res.status !== 200) {
            console.warn(`[g4-scraper] ${model}: HTTP ${res.status} en ${url}`);
            return null;
        }
        const parsed = parseProductPage(String(res.data || ''), url);
        if (!parsed) console.warn(`[g4-scraper] ${model}: la página no tiene imágenes`);
        return parsed;
    } catch (err) {
        console.warn(`[g4-scraper] ${model}: ${err.message}`);
        return null;
    }
}

function scrapeProductImages(model) {
    const key = String(model || '').trim();
    if (!key) return Promise.resolve(null);
    const cacheKey = key.toLowerCase();
    if (!cache.has(cacheKey)) cache.set(cacheKey, fetchProductImages(key));
    return cache.get(cacheKey);
}

async function urlExists(url) {
    try {
        const res = await axios.head(url, {
            timeout: TIMEOUT_MS,
            headers: { 'User-Agent': USER_AGENT },
            validateStatus: () => true,
        });
        return res.status === 200 && /^image\//i.test(String(res.headers['content-type'] || ''));
    } catch (_) {
        return false;
    }
}

module.exports = { scrapeProductImages, parseProductPage, urlExists };
