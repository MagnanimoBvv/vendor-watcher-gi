// Reglas por tienda (shops.json → "filters") que deciden qué productos del proveedor
// entran a la tienda. Una tienda sin "filters" recibe el catálogo completo.
//
// Cada regla del registro implementa keepProduct(normalized, rule, ctx, state) → boolean.
// Para agregar un tipo nuevo (p. ej. "colors" para bmv) basta con otra entrada en RULES;
// si el filtro es a nivel variante hará falta además un hook en expandVariantsForUpload
// de cada adapter.

function getShopFilters(shop) {
    return Array.isArray(shop && shop.filters) ? shop.filters : [];
}

function getShopFilter(shop, type) {
    return getShopFilters(shop).find(f => f && f.type === type) || null;
}

const RULES = {
    printingTechniques: {
        validate(rule, ctx) {
            if (!Array.isArray(rule.allow) || rule.allow.length === 0) {
                throw new Error('filtro printingTechniques requiere "allow" con al menos una técnica');
            }
            if (typeof ctx.adapter.getLiteralPrintingTechniques !== 'function') {
                throw new Error(`Adapter ${ctx.vendor.adapter} no implementa getLiteralPrintingTechniques`);
            }
        },
        keepProduct(normalized, rule, ctx, state) {
            const { values, unknown } = ctx.adapter.getLiteralPrintingTechniques(normalized);
            for (const u of unknown) state.unknown.add(u);
            return values.some(v => rule.allow.includes(v));
        },
    },
};

function applyShopFilters(vendorProducts, ctx) {
    const filters = getShopFilters(ctx.shop);
    const excludedCodes = new Set();
    if (filters.length === 0) return { kept: vendorProducts, excludedCodes };

    for (const rule of filters) {
        const impl = RULES[rule && rule.type];
        if (!impl) throw new Error(`filtro desconocido en shops.json: ${JSON.stringify(rule)}`);
        if (impl.validate) impl.validate(rule, ctx);
    }

    const state = { unknown: new Set() };
    const kept = [];
    for (const v of vendorProducts) {
        const keep = filters.every(rule => RULES[rule.type].keepProduct(v, rule, ctx, state));
        if (keep) kept.push(v);
        else excludedCodes.add(v.code);
    }

    for (const u of state.unknown) {
        console.warn(`  [filtro] técnica sin clasificar: "${u}" (se trata como no permitida)`);
    }

    if (vendorProducts.length > 0 && kept.length === 0) {
        throw new Error(`los filtros excluirían los ${vendorProducts.length} productos del catálogo; se aborta por seguridad`);
    }

    return { kept, excludedCodes };
}

module.exports = { getShopFilters, getShopFilter, applyShopFilters };
