const { makeShopifyClient } = require('../shopifyClient');
const { buildHandle } = require('../handleParser');
const { printableSurface } = require('./surfaces');
const { addCantidadOption, expandVariantForShopify, getShopifyVariantKey, mapShopMetafields, buildClassificationMetafields, filterMetafieldKeys, resolveLiteralTechniques } = require('./_shared');
const { normalizedSurfaces, printingTechniques, literalPrintingTechniques, secondaryOptions, primaryCategories, extraCategories } = require('./importacionesusb.constants');

function norm(s) {
    return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

function skuParts(sku) {
    const [model = '', segment = '', color = ''] = String(sku || '').split('-');
    return { model, segment, color };
}

const VARIANT_FIELDS = 'sku title price inventoryQuantity image { url }';

const CATALOG_QUERY = `
    query ($cursor: String) {
        products(first: 50, after: $cursor, query: "status:active", sortKey: ID) {
            pageInfo { hasNextPage endCursor }
            nodes {
                id
                title
                description
                collections(first: 30) { nodes { title } }
                featuredMedia { ... on MediaImage { image { url } } }
                media(first: 50) { nodes { ... on MediaImage { image { url } } } }
                medidas: metafield(namespace: "custom", key: "medidas") { value }
                material: metafield(namespace: "custom", key: "material") { value }
                tecnica: metafield(namespace: "custom", key: "tecnica") { value }
                piezasPorCaja: metafield(namespace: "custom", key: "piezas_por_caja") { value }
                variants(first: 100) {
                    pageInfo { hasNextPage endCursor }
                    nodes { ${VARIANT_FIELDS} }
                }
            }
        }
    }
`;

const REMAINING_VARIANTS_QUERY = `
    query ($id: ID!, $cursor: String) {
        product(id: $id) {
            variants(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes { ${VARIANT_FIELDS} }
            }
        }
    }
`;

function makeSourceClient(vendor, env) {
    return makeShopifyClient({
        graphqlUrl: env[vendor.graphqlUrlEnv],
        token: env[vendor.tokenEnv],
    });
}

async function fetchAllVariants(client, product) {
    const variants = [...product.variants.nodes];
    let pageInfo = product.variants.pageInfo;
    while (pageInfo && pageInfo.hasNextPage) {
        const res = await client.graphql(REMAINING_VARIANTS_QUERY, { id: product.id, cursor: pageInfo.endCursor });
        const page = res.data.product.variants;
        variants.push(...page.nodes);
        pageInfo = page.pageInfo;
    }
    return variants;
}

async function fetchSourceProducts(client) {
    const products = [];
    let cursor = null;
    for (;;) {
        const res = await client.graphql(CATALOG_QUERY, { cursor });
        const page = res.data.products;
        for (const p of page.nodes) {
            p.variants = await fetchAllVariants(client, p);
            products.push(p);
        }
        if (!page.pageInfo.hasNextPage) break;
        cursor = page.pageInfo.endCursor;
    }
    return products;
}

function metafieldValue(mf) {
    return mf && mf.value != null ? mf.value : '';
}

function imageUrl(node) {
    return (node && node.image && node.image.url) || '';
}

function toRows(product) {
    const featured = imageUrl(product.featuredMedia);
    const imagenes = [...new Set([featured, ...product.media.nodes.map(imageUrl)].filter(Boolean))];
    const shared = {
        nombre: product.title,
        descripcion: product.description,
        medidas: metafieldValue(product.medidas),
        material: metafieldValue(product.material),
        tecnica: metafieldValue(product.tecnica),
        piezas_por_caja: metafieldValue(product.piezasPorCaja),
        colecciones: product.collections.nodes.map(c => c.title),
        imagenes,
    };
    return product.variants.map(v => ({
        sku: v.sku,
        variante: v.title,
        inventario: v.inventoryQuantity,
        precio: Number(v.price),
        imagen: imageUrl(v) || featured,
        ...shared,
    }));
}

async function fetchCatalog({ vendor, env = process.env }) {
    const client = makeSourceClient(vendor, env);
    const products = await fetchSourceProducts(client);
    if (products.length === 0) {
        throw new Error('[importacionesusb] la tienda Shopify de IUSB no devolvió productos activos');
    }

    const chunks = [];
    for (const product of products) {
        const rows = toRows(product).filter(r => {
            if (skuParts(r.sku).model) return true;
            console.warn(`[importacionesusb] skip variante sin SKU: ${product.title} / ${r.variante}`);
            return false;
        });
        if (rows.length > 0) chunks.push(rows);
    }
    chunks.sort((a, b) => String(a[0].sku).localeCompare(String(b[0].sku)));

    const byModel = new Map();
    for (const rows of chunks) {
        for (const p of rows) {
            const { model } = skuParts(p.sku);
            if (!byModel.has(model)) byModel.set(model, []);
            byModel.get(model).push(p);
        }
    }

    const out = [];
    for (const [model, group] of byModel) {
        const head = group[0];
        out.push({
            code: model.toLowerCase(),
            name: head.nombre,
            rawPrice: Number(head.precio),
            isNewExplicit: null,
            isDiscontinuedExplicit: null,
            isOnOfferExplicit: null,
            variants: group.map(v => ({
                sku: v.sku,
                key: v.sku,
                name: v.variante,
                rawPrice: Number(v.precio),
                available: Number(v.inventario) > 0,
                raw: v,
            })),
            raw: { head, group },
        });
    }
    return out;
}

function matchSecondary(segment) {
    return secondaryOptions.find(o => o.match.test(segment)) || null;
}

function getSecondaryOptionName(group) {
    for (const v of group) {
        const m = matchSecondary(skuParts(v.sku).segment);
        if (m) return m.option;
    }
    return null;
}

function getOptionValues(rawVariant, secondaryName) {
    const { segment, color: colorCode } = skuParts(rawVariant.sku);
    const parts = String(rawVariant.variante || '').split(' / ').map(s => s.trim());
    const color = parts[0] || colorCode;
    const values = [{ optionName: 'Color', name: color }];
    if (secondaryName) {
        const m = matchSecondary(segment);
        const secondary = parts.slice(1).join(' / ') || (m && m.label) || segment;
        values.push({ optionName: secondaryName, name: secondary });
    }
    return values;
}

function printingTechTokens(raw) {
    return norm(raw).split(/\s*(?:-|,|\/|\by\b)\s*/).map(s => s.trim()).filter(Boolean);
}

function getPrintingTechs(raw) {
    const tokens = printingTechTokens(raw);
    const normalized = [];
    const display = [];
    for (const t of tokens) {
        const tech = printingTechniques[t];
        if (!tech) continue;
        if (!normalized.includes(tech.normalized)) normalized.push(tech.normalized);
        if (!display.includes(tech.display)) display.push(tech.display);
    }
    return { normalized: normalized.join('-'), display: display.join(', ') };
}

function ruleMatches(rule, collections) {
    if (rule.all && !rule.all.every(c => collections.has(norm(c)))) return false;
    if (rule.any && !rule.any.some(c => collections.has(norm(c)))) return false;
    return true;
}

function getCategories(head) {
    const collections = new Set((head.colecciones || []).map(norm));
    const tags = [];

    const primary = primaryCategories.find(rule => ruleMatches(rule, collections));
    if (primary) {
        const value = norm(primary.field ? head[primary.field] : '');
        const matched = (primary.cases || []).find(([re]) => re.test(value));
        tags.push(matched ? matched[1] : primary.tags);
    }
    for (const rule of extraCategories) {
        if (ruleMatches(rule, collections)) tags.push(rule.tags);
    }

    return [...new Set(tags.join(',').split(',').map(s => s.trim()).filter(Boolean))].join(',');
}

function getLiteralPrintingTechniques(normalized) {
    return resolveLiteralTechniques(printingTechTokens(normalized.raw.head.tecnica), literalPrintingTechniques);
}

function buildMetafieldsForUpdate(normalized, ctx, keys) {
    const head = normalized.raw.head;
    const techs = getPrintingTechs(head.tecnica);
    const logical = buildClassificationMetafields({
        material: printableSurface(head.material, head.descripcion, normalizedSurfaces),
        materialFront: head.material || '',
        tecnicas: techs.normalized,
        tecnicasFront: techs.display,
    });
    return mapShopMetafields(filterMetafieldKeys(logical, keys), ctx.shop, { literalTechniques: getLiteralPrintingTechniques(normalized).values });
}

function buildProductInput(normalized, ctx) {
    const { shop, vendor } = ctx;
    const head = normalized.raw.head;
    const model = skuParts(head.sku).model;
    const techs = getPrintingTechs(head.tecnica);
    const material = printableSurface(head.material, head.descripcion, normalizedSurfaces);
    const secondaryName = getSecondaryOptionName(normalized.raw.group);

    const metafields = [
        { key: 'material', namespace: 'custom', type: 'single_line_text_field', value: material },
        { key: 'material_front', namespace: 'custom', type: 'single_line_text_field', value: String(head.material || '').trim() },
        { key: 'medidas', namespace: 'custom', type: 'single_line_text_field', value: String(head.medidas || '').trim() },
        { key: 'tecnicas_de_impresion', namespace: 'custom', type: 'single_line_text_field', value: techs.normalized },
        { key: 'tecnicas_de_impresion_front', namespace: 'custom', type: 'single_line_text_field', value: techs.display },
        { key: 'detalles', namespace: 'custom', type: 'multi_line_text_field', value: String(head.descripcion || '').trim() },
        { key: 'piezas_por_caja', namespace: 'custom', type: 'single_line_text_field', value: String(head.piezas_por_caja || '').trim() },
    ].filter(m => m.value);

    const base = {
        handle: buildHandle(shop, vendor, normalized.code, normalized.name),
        title: `${String(head.nombre || '').trim()} ${model}`.trim().toUpperCase(),
        descriptionHtml: head.descripcion,
        vendor: vendor.name,
        tags: getCategories(head),
        metafields: mapShopMetafields(metafields, shop, { literalTechniques: getLiteralPrintingTechniques(normalized).values }),
        productOptions: [
            { name: 'Color', values: [{ name: 'Default' }] },
            ...(secondaryName ? [{ name: secondaryName, values: [{ name: 'Default' }] }] : []),
        ],
    };
    return { input: addCantidadOption(base, shop), meta: { secondaryName } };
}

function galleryUrls(group) {
    return [...new Set([
        ...group.flatMap(v => v.imagenes || []),
        ...group.map(v => v.imagen),
    ].filter(Boolean))];
}

function buildMedia(group) {
    const title = String((group[0] && group[0].nombre) || '').trim();
    return galleryUrls(group).map(url => {
        const firstUser = group.find(v => v.imagen === url);
        const alt = firstUser ? getOptionValues(firstUser, null)[0].name : title;
        return { alt, mediaContentType: 'IMAGE', originalSource: url };
    });
}

function resolveMediaId(rawVariant, color, productMediaNodes, imageUrls) {
    if (!productMediaNodes || productMediaNodes.length === 0) return null;
    const idx = imageUrls.indexOf(rawVariant.imagen);
    if (idx >= 0 && productMediaNodes.length === imageUrls.length) return productMediaNodes[idx].id;
    const matched = productMediaNodes.find(m => m.alt === color);
    return matched ? matched.id : productMediaNodes[0].id;
}

function buildBaseVariantPayload(rawVariant, productMediaNodes, ctx, secondaryName, imageUrls) {
    const { locationId, computeTargetPrice, computeTargetCost } = ctx;
    const rawPrice = Number(rawVariant.precio);
    const optionValues = getOptionValues(rawVariant, secondaryName);
    const mediaId = resolveMediaId(rawVariant, optionValues[0].name, productMediaNodes, imageUrls);

    return {
        inventoryItem: { sku: rawVariant.sku, tracked: true, cost: computeTargetCost(rawPrice) },
        ...(mediaId ? { mediaId } : {}),
        inventoryQuantities: [{ availableQuantity: Number(rawVariant.inventario) || 0, locationId }],
        optionValues,
        price: computeTargetPrice(rawPrice),
        taxable: false,
    };
}

function expandVariantsForUpload(normalized, ctx, productResponse) {
    const productMediaNodes = productResponse && productResponse.media && productResponse.media.nodes;
    const secondaryName = getSecondaryOptionName(normalized.raw.group);
    const imageUrls = galleryUrls(normalized.raw.group);
    const out = [];
    for (const v of normalized.raw.group) {
        const base = buildBaseVariantPayload(v, productMediaNodes, ctx, secondaryName, imageUrls);
        out.push(...expandVariantForShopify(base, ctx.shop));
    }
    return out;
}

async function uploadNewProduct(normalized, ctx) {
    const { input } = buildProductInput(normalized, ctx);
    const media = buildMedia(normalized.raw.group);
    const productResponse = await ctx.shopifyFns.productCreate(input, media);
    if (!productResponse || !productResponse.id) throw new Error(`productCreate vacío para ${normalized.code}`);
    const expanded = expandVariantsForUpload(normalized, ctx, productResponse);
    await ctx.shopifyFns.productVariantsBulkCreate(productResponse.id, expanded.map(e => e.payload));
    await ctx.shopifyFns.publishProduct(productResponse.id, ctx.publications);
    return productResponse;
}

module.exports = {
    fetchCatalog,
    buildProductInput,
    buildMetafieldsForUpdate,
    getLiteralPrintingTechniques,
    expandVariantsForUpload,
    uploadNewProduct,
    buildAllMedia: (n) => buildMedia(n.raw.group),
    buildVariantPayloadForExisting: (e) => e.payload,
    getShopifyVariantKey,
};
