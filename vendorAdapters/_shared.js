const axios = require('axios');
const sharp = require('sharp');
const { getShopFilter } = require('../shopFilters');

const DEFAULT_SCALES = [100, 500, 1000];

function getScales(shop) {
    return Array.isArray(shop.scales) && shop.scales.length > 0 ? shop.scales : DEFAULT_SCALES;
}

function isEscalas(shop) {
    return shop && shop.productFormat === 'escalas';
}

function addCantidadOption(productInput, shop) {
    if (!isEscalas(shop)) return productInput;
    return {
        ...productInput,
        productOptions: [
            ...productInput.productOptions,
            { name: 'Cantidad', values: [{ name: 'Default' }] },
        ],
    };
}

function getShopifyVariantKey(shopifyVariant, shop) {
    const sku = shopifyVariant.sku || '';
    if (!isEscalas(shop)) return sku;
    const cantidadOpt = (shopifyVariant.selectedOptions || []).find(o => o.name === 'Cantidad');
    if (!cantidadOpt) return sku;
    return `${sku}::${cantidadOpt.value}`;
}

function expandVariantForShopify(baseVariant, shop) {
    if (!isEscalas(shop)) {
        return [{
            key: baseVariant.inventoryItem.sku,
            payload: baseVariant,
            cantidad: null,
        }];
    }
    const scales = getScales(shop);
    const out = [];
    for (const cantidad of scales) {
        const copy = JSON.parse(JSON.stringify(baseVariant));
        copy.price = (Number(baseVariant.price) * cantidad).toFixed(2);
        if (copy.inventoryItem && copy.inventoryItem.cost != null) {
            copy.inventoryItem.cost = (Number(baseVariant.inventoryItem.cost) * cantidad).toFixed(2);
        }
        if (Array.isArray(copy.inventoryQuantities) && copy.inventoryQuantities[0]) {
            const stock = Number(copy.inventoryQuantities[0].availableQuantity) || 0;
            copy.inventoryQuantities[0].availableQuantity = stock >= cantidad ? 1 : 0;
        }
        copy.unitPriceMeasurement = {
            quantityValue: cantidad,
            quantityUnit: 'ITEM',
            referenceValue: 1,
            referenceUnit: 'ITEM',
        };
        copy.showUnitPrice = true;
        copy.optionValues = [
            ...(baseVariant.optionValues || []).filter(o => o.optionName !== 'Cantidad'),
            { name: String(cantidad), optionName: 'Cantidad' },
        ];
        out.push({
            key: `${baseVariant.inventoryItem.sku}::${cantidad}`,
            payload: copy,
            cantidad,
        });
    }
    return out;
}

async function downloadAndStageImage(url, filename, shopifyFns, opts = {}) {
    const response = await axios.get(url, { responseType: 'arraybuffer' });
    let buffer = Buffer.from(response.data, 'binary');
    const MAX = 20 * 1024 * 1024;
    if (buffer.length > MAX) {
        buffer = await sharp(buffer).jpeg({ quality: 80 }).toBuffer();
    }
    const safeName = String(filename || 'image').replace(/[^a-zA-Z0-9._-]+/g, '-') + '.jpg';
    const target = await shopifyFns.createStagedUpload([{
        filename: safeName,
        httpMethod: 'POST',
        mimeType: 'image/jpeg',
        resource: 'IMAGE',
    }]);
    return await shopifyFns.uploadFileToStagedTarget(target, buffer, safeName);
}

async function buildMediaFromUrls(urls, ctx, { stage = false } = {}) {
    const media = [];
    for (const item of urls) {
        const url = typeof item === 'string' ? item : item.url;
        const alt = typeof item === 'string' ? '' : (item.alt || '');
        if (!url) continue;
        try {
            const finalUrl = stage
                ? await downloadAndStageImage(url, alt || 'img', ctx.shopifyFns)
                : url;
            media.push({ alt, mediaContentType: 'IMAGE', originalSource: finalUrl });
        } catch (err) {
            console.warn(`[media] skip ${url}: ${err.message}`);
        }
    }
    return media;
}

function slugify(s) {
    return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

function literalKey(s) {
    return String(s == null ? '' : s)
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\.+$/, '')
        .trim();
}

function resolveLiteralTechniques(tokens, map) {
    const values = [];
    const unknown = [];
    for (const t of tokens || []) {
        const key = literalKey(t);
        if (!key) continue;
        if (!Object.prototype.hasOwnProperty.call(map, key)) {
            if (!unknown.includes(key)) unknown.push(key);
            continue;
        }
        for (const v of String(map[key]).split('-').map(s => s.trim()).filter(Boolean)) {
            if (!values.includes(v)) values.push(v);
        }
    }
    return { values, unknown };
}

function applyLiteralTechniques(logicalMetafields, shop, literalTechniques) {
    const rule = getShopFilter(shop, 'printingTechniques');
    if (!rule || !Array.isArray(literalTechniques)) return logicalMetafields;
    const value = literalTechniques.filter(t => rule.allow.includes(t)).join('-');
    return logicalMetafields.map(mf => (mf && mf.key === 'tecnicas_de_impresion' ? { ...mf, value } : mf));
}

function mapShopMetafields(logicalMetafields, shop, opts = {}) {
    logicalMetafields = applyLiteralTechniques(logicalMetafields, shop, opts.literalTechniques);
    const mapping = shop && shop.metafields;
    if (!mapping) return logicalMetafields;

    const out = [];
    for (const mf of logicalMetafields) {
        if (mf == null) continue;
        const target = mapping[mf.key];
        if (!target) continue;
        if (typeof target === 'string') {
            out.push({ ...mf, key: target });
        } else if (typeof target === 'object') {
            out.push({ ...mf, key: target.key || mf.key, namespace: target.namespace || mf.namespace });
        }
    }
    return out;
}

function joinComma(value, sep = '/') {
    const arr = Array.isArray(value) ? value : String(value == null ? '' : value).split(sep);
    return arr.map(s => String(s).trim()).filter(Boolean).join(', ');
}

const CLASSIFICATION_METAFIELD_KEYS = {
    material: 'material',
    materialFront: 'material_front',
    tecnicas: 'tecnicas_de_impresion',
    tecnicasFront: 'tecnicas_de_impresion_front',
};

function buildClassificationMetafields(values) {
    const out = [];
    for (const [prop, key] of Object.entries(CLASSIFICATION_METAFIELD_KEYS)) {
        if (values[prop] === undefined) continue;
        out.push({ key, namespace: 'custom', type: 'single_line_text_field', value: values[prop] || '' });
    }
    return out;
}

function filterMetafieldKeys(logicalMetafields, keys) {
    if (!keys || keys.length === 0) return logicalMetafields;
    return logicalMetafields.filter(m => keys.includes(m.key));
}

module.exports = {
    DEFAULT_SCALES,
    getScales,
    isEscalas,
    addCantidadOption,
    getShopifyVariantKey,
    expandVariantForShopify,
    downloadAndStageImage,
    buildMediaFromUrls,
    mapShopMetafields,
    slugify,
    joinComma,
    literalKey,
    resolveLiteralTechniques,
    buildClassificationMetafields,
    filterMetafieldKeys,
};
