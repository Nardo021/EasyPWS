export { type AdapterRegistry, createAdapterRegistry } from "./registry.js";
export {
  OMKAR_LISTING_MAX_PAGES,
  OMKAR_LISTING_PAGE_SIZE,
  assessListingPage,
  classifyQuote,
  compareStoreQuotes,
  SOURCE_CURRENT_WINDOW_MS,
  SOURCE_FUTURE_SKEW_MS,
  trustedUtcMs,
} from "./evidence/contract.js";
export type {
  AvailabilityVerdict,
  CacheProvenance,
  CatalogueEnumeration,
  FreshnessVerdict,
  ListingPageAssessment,
  PromotionConfidence,
  PromotionKind,
  QuoteClassification,
  QuoteEvidenceInput,
  RetrievalState,
  SchemaVerdict,
  SourceAge,
  SourceTimestampState,
  StoreParameterVerdict,
  StorePriceVerdict,
  StoreQuoteComparison,
} from "./evidence/contract.js";
export { createFixtureProvider, type FixtureProvider, type FixtureScript } from "./provider/fixture.js";
export {
  normalizeProductQuote,
  type NormalizationResult,
  type NormalizedProviderQuote,
} from "./provider/normalize.js";
export {
  COLES_MARRICKVILLE_STORE_ID,
  mapOmkarProduct,
  omkarProductRows,
  parseColesManagementSku,
  parseColesProductId,
  type MapOmkarResult,
  type MappedOmkarProduct,
} from "./provider/omkar-map.js";
export {
  ManualClock,
  ProviderRouter,
  systemRouterClock,
  type BulkIntegrity,
  type CollectionRouteResult,
  type ProductRouteResult,
  type RouterClock,
  type RouterConfig,
  type StoreRouteResult,
} from "./provider/router.js";
export { ColesAdapter } from "./coles/adapter.js";
export { WoolworthsAdapter } from "./woolworths/adapter.js";
export { GenericScraperAdapter } from "./generic/adapter.js";
