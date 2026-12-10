const { makeShopifyClient } = require('./shopifyClient');
const { makeShopifyFunctions } = require('./shopifyFunctions');
const { getAdapter } = require('./vendorAdapters');
const { parseHandle } = require('./handleParser');
const { computeTargetPrice, computeTargetCost } = require('./pricing');
const { applyShopFilters } = require('./shopFilters');
const {
    expireTagWindows,
    reconcileNewProducts,
    reconcileDiscontinued,
    reconcilePricing,
    reconcileVariants,
    reconcileProductTexts,
    reconcileMetafields,
} = require('./reconcilers');

async function runShopVendor(shop, vendor, opts, report) {
    const entry = report.start(shop, vendor);
    console.log(`\n=== ${shop.shop} / ${vendor.name} ${opts.dryRun ? '[DRY-RUN]' : ''} ===`);

    const token = process.env[shop.tokenEnv];
    const graphqlUrl = process.env[shop.graphqlUrlEnv];
    if (!token || !graphqlUrl) {
        report.logError(entry, 'config', new Error(`Faltan env vars: ${shop.tokenEnv} / ${shop.graphqlUrlEnv}`));
        return;
    }

    const client = makeShopifyClient({ graphqlUrl, token, dryRun: opts.dryRun });
    const shopifyFns = makeShopifyFunctions(client);
    const adapter = getAdapter(vendor.adapter);

    let vendorProducts;
    try {
        vendorProducts = await adapter.fetchCatalog({ vendor, env: process.env });
        console.log(`  vendor: ${vendorProducts.length} productos`);
        if (vendorProducts.length === 0) {
            throw new Error('el proveedor devolvió un catálogo vacío');
        }
    } catch (err) {
        report.logError(entry, 'fetchCatalog', err);
        return;
    }

    let shopifyProducts;
    try {
        shopifyProducts = await shopifyFns.getProductsByVendor(vendor.name);
        console.log(`  shopify (vendor:${vendor.name}): ${shopifyProducts.length} productos`);
    } catch (err) {
        report.logError(entry, 'getProductsByVendor', err);
        return;
    }

    const shopifyByCode = new Map();
    for (const p of shopifyProducts) {
        const parsed = parseHandle(p.handle, shop, p);
        if (!parsed) {
            console.warn(`  [skip] handle no parseable: ${p.handle}`);
            continue;
        }
        if (parsed.abbr !== vendor.abbr) continue;
        shopifyByCode.set(parsed.code, p);
    }
    console.log(`  cruzados por handle: ${shopifyByCode.size}`);

    const ctx = {
        shop,
        vendor,
        adapter,
        shopifyFns,
        report,
        entry,
        metafieldKeys: opts.metafieldKeys || null,
        mediaRefreshed: new Set(),
        excludedCodes: new Set(),
    };

    try {
        const { kept, excludedCodes } = applyShopFilters(vendorProducts, ctx);
        if (kept !== vendorProducts) {
            console.log(`  filtros de tienda: ${excludedCodes.size} de ${vendorProducts.length} productos excluidos`);
        }
        vendorProducts = kept;
        ctx.excludedCodes = excludedCodes;
    } catch (err) {
        report.logError(entry, 'filters', err);
        return;
    }

    if (opts.updateMetafields) {
        await reconcileMetafields(vendorProducts, shopifyByCode, ctx, { mode: 'clear' });
        return;
    }

    let locationId, publications;
    try {
        locationId = await shopifyFns.getLocationId();
        publications = await shopifyFns.getPublications();
    } catch (err) {
        report.logError(entry, 'bootstrap', err);
        return;
    }

    ctx.locationId = locationId;
    ctx.publications = publications;
    ctx.computeTargetPrice = (raw, rawVariant) => computeTargetPrice(raw, shop, vendor, rawVariant);
    ctx.computeTargetCost = (raw, rawVariant) => computeTargetCost(raw, vendor, rawVariant);

    await expireTagWindows(shopifyProducts, ctx);
    await reconcileDiscontinued(vendorProducts, shopifyByCode, ctx);
    await reconcileNewProducts(vendorProducts, shopifyByCode, ctx);
    await reconcileVariants(vendorProducts, shopifyByCode, ctx);
    await reconcileProductTexts(vendorProducts, shopifyByCode, ctx);
    await reconcilePricing(vendorProducts, shopifyByCode, ctx);
    await reconcileMetafields(vendorProducts, shopifyByCode, ctx, { mode: 'keep' });
}

module.exports = { runShopVendor };
