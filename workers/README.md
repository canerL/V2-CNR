# Workers (Departman Modülleri)

Bu klasördeki her alt klasör bağımsız bir **Cloudflare Worker** modülüdür.

## Yeni Departman / Entegrasyon Ekleme
Başka bir sohbet penceresinde yeni bir entegrasyon (ör. `channel-tsoft`, `channel-shopify`, `marketplace-trendyol`, `accounting-parasut`) geliştirirken:

1. Yeni klasörü sadece `workers/<modül-adı>/` altında açın.
2. `@omni-commerce/shared-contracts` içindeki `IChannelAdapter` veya `IAccountingAdapter` arayüzünü uygulayın.
3. Kendi `wrangler.toml`, `package.json`, mapper katmanı ve mock testlerinizi klasör içinde tutun.
4. Hazır olduğunda `workers/api-gateway/wrangler.toml` içine tek bir Service Binding ekleyerek ana sisteme bağlayın.
