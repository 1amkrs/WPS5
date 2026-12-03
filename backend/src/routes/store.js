import { Router } from 'express';
import { getDeals } from '../services/playstationService.js';
import { getStoreCatalog, getStoreItemDetails } from '../services/storeCatalogService.js';

const router = Router();

router.get('/deals', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1';
    const deals = await getDeals({ forceRefresh });
    res.json(deals);
  } catch (error) {
    console.error('[StoreRoute] Error obteniendo ofertas:', error);
    res.status(500).json({ error: 'Error obteniendo ofertas de PlayStation Store' });
  }
});

router.get('/catalog', async (req, res) => {
  try {
    const { tab, q, locale } = req.query;
    const catalog = await getStoreCatalog({ tab, q, locale });
    res.json(catalog);
  } catch (error) {
    console.error('[StoreRoute] Error obteniendo catálogo:', error);
    res.status(500).json({ error: 'Error obteniendo catálogo de tienda' });
  }
});

router.get('/details', async (req, res) => {
  try {
    const { steamAppId, psnId, psnRoute, title, locale } = req.query;
    const details = await getStoreItemDetails({ steamAppId, psnId, psnRoute, title, locale });
    res.json(details);
  } catch (error) {
    console.error('[StoreRoute] Error obteniendo detalles:', error);
    res.status(500).json({ error: 'Error obteniendo detalles del juego' });
  }
});

router.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'wps5-store-api' });
});

router.get('/steam-search', async (req, res) => {
  try {
    const term = String(req.query.term || '').trim();
    const l = String(req.query.l || 'english').trim();
    if (!term) return res.json({ total: 0, items: [] });
    const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=${encodeURIComponent(l)}&cc=US`;
    const upstream = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'WPS5-Launcher/1.1.7' },
    });
    if (!upstream.ok) return res.status(upstream.status).json({ total: 0, items: [] });
    const data = await upstream.json();
    res.json(data);
  } catch (error) {
    console.error('[StoreRoute] Steam search proxy error:', error?.message || error);
    res.json({ total: 0, items: [] });
  }
});

export default router;
