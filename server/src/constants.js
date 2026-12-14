// Dedicated 100% to Shopee Singapore (shopee.sg / affiliate.shopee.sg / SGD)
export const SG_META = {
  region: 'sg',
  domain: 'shopee.sg',
  affiliateDomain: 'affiliate.shopee.sg',
  currency: 'SGD',
  currencySymbol: 'S$',
  imgCdn: 'https://down-sg.img.susercontent.com',
};

export const REGION_META = {
  sg: SG_META,
};

export function getRegionMeta() {
  return SG_META;
}

export const COMMISSION_CACHE_TTL_MS = Number(process.env.COMMISSION_CACHE_TTL_HOURS || 36) * 3600 * 1000;
export const SNAPSHOT_MIN_INTERVAL_MS = Number(process.env.SNAPSHOT_MIN_INTERVAL_MINUTES || 30) * 60 * 1000;
export const WORKER_OFFLINE_MS = 90 * 1000;
export const JOB_LEASE_TIMEOUT_MS = 4 * 60 * 1000;
export const PAGES_PER_MICRO_JOB = 3;
export const COMMISSION_BATCH_SIZE = 12;
