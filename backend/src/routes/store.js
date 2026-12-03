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

export default router;
