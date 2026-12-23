# Proje Geliştirme Kuralları (Anayasa)

Bu dosya, projenin tüm modüllerinde, Cloudflare Worker'larında ve masaüstü uygulamasında zorunlu olarak uyulması gereken mühendislik kurallarını tanımlar.

## Temel Kurallar
1. **Sıfır Firma İzi (White-Label & Multi-Tenant):** Kodda, dosya adında, class/ID/değişken isminde, veritabanında veya loglarda hiçbir müşteri/firma adı geçmeyecek. Tüm firma bilgileri ve ayarları dinamik olarak veritabanından/config'den okunacak.
2. **Eklenti (Adapter) Mimarisi:** Her pazaryeri, her e-ticaret altyapısı (T-Soft, Shopify, WooCommerce vb.) ve her muhasebe/ERP programı ortak bir arayüzü (`IChannelAdapter`, `IAccountingAdapter`) uygulayacak. Yeni bir altyapı eklemek çekirdek koda dokunmadan sadece yeni bir adaptör yazarak mümkün olacak.
3. **Çekirdek (Core) İzolasyonu:** Ürün, varyant, stok, fiyat, sipariş ve fatura iş kuralları arayüzden (UI) ve dış API'lerden tamamen ayrı tutulacak.
4. **Mevcut Çalışanı Bozmama (Regresyon Koruması):** Bir modülde düzenleme veya yeni özellik eklenirken diğer modüllere dokunulmayacak; ortak kodlar geriye dönük uyumlu güncellenecek ve kritik akışlar (stok, sipariş, fatura) testlerle korunacak.
5. **Temiz ve Modüler Kod:** Tek sorumluluk prensibi (SOLID), kısa ve okunabilir fonksiyonlar, net klasör yapısı ve katı tip güvenliği (`strict: true`, `any` yasağı) uygulanacak.

## Veri Tutarlılığı, Finans ve Güvenlik
6. **Tekrarlı İşlem Koruması (Idempotency):** Aynı siparişin iki kez çekilmesi, stokun iki kez düşülmesi veya faturanın mükerrer kesilmesi benzersiz işlem anahtarlarıyla (`idempotencyKey`) teknik olarak engellenecek.
7. **Kuyruk (Queue) ve Hata Dayanıklılığı:** Stok/fiyat/sipariş senkronizasyonları kalıcı arka plan kuyruğu (Cloudflare Queues) üzerinden çalışacak; internet veya API kesintisinde işlem kaybolmayacak, otomatik yeniden denenecek (retry + rate limit koruması).
8. **Kuruş ve Vergi Hassasiyeti:** Fiyat, KDV, iskonto ve komisyon hesaplarında `float` kullanılmayacak; kuruş bazlı tam sayı (`amountMinor: integer`) ve baz puan (`taxRateBps: integer`) kullanılacak.
9. **Arayüzü Kilitlememe (Masaüstü Performansı):** Electron/masaüstü tarafında ağır veri ve API işleri arayüz thread'inde değil, Cloudflare Workers veya ayrı arka plan sürecinde çalışacak.
10. **Güvenlik ve Loglama:** API key, token ve muhasebe şifreleri şifreli (AES-GCM) saklanacak; tüm API istek/yanıtları ve kritik işlemler hassas veriler maskelenerek loglanacak.
11. **Sürümlü Veritabanı Göçleri (Migration):** Veritabanı değişiklikleri elle değil, geri alınabilir numaralı SQL migration dosyalarıyla (`packages/core-db/migrations/`) yapılacak; güncelleme öncesi otomatik yedek alınacak.
12. **Standart Veri Modeli (Canonical Model):** T-Soft, Shopify, pazaryerleri ve muhasebe sistemlerinin farklı veri formatları, giriş/çıkışta `packages/shared-contracts` içindeki tek standart modele dönüştürülecek (mapper katmanı).

## Çoklu Sohbet ve Paralel Departman Kuralları
13. **Klasör Sınırı (Scope Kuralı):** Her sohbet penceresi sadece kendi sorumlu olduğu modül/worker klasöründe (ör. `workers/channel-tsoft/`, `workers/channel-shopify/`) geliştirme yapacak; ortak çekirdek (`packages/`) veya başka departmanların dosyalarını habersiz değiştirmeyecek.
14. **Tek Ortak Sözleşme (Shared Contracts):** Ürün, sipariş, stok ve hata formatları her pencerede yeniden uydurulmayacak; tüm departmanlar `packages/shared-contracts` paketindeki tiplere ve Zod şemalarına birebir uyacak.
15. **Veritabanı ve İletişim İzolasyonu:** Farklı worker'lar birbirinin iç tablolarına doğrudan müdahale etmeyecek; departmanlar arası haberleşme sadece standart Queue olaylarıyla (`ORDER_IMPORTED`, `STOCK_SYNC_REQUESTED` vb.) veya Service Binding sözleşmeleriyle yapılacak.
16. **Bağımsız Test Edilebilirlik:** Her worker/departman, diğer modüller henüz yazılmamış olsa bile mock verilerle kendi başına çalışıp test edilebilecek şekilde geliştirilecek.

## Cloudflare Workers ve GitHub Güncelleme Kuralları
17. **Edge/V8 Uyumluluğu:** Worker'larda Node.js'e özgü `fs`, `path` veya ağır kütüphaneler kullanılmayacak; standart Web API'leri (`fetch`, `Web Crypto API`) ve hafif paketler (Hono, Zod) tercih edilecek.
18. **İzole `wrangler.toml` ve Binding Sözleşmesi:** Her worker kendi `wrangler.toml` dosyasına sahip olacak; D1, Queue ve Service Binding isimleri ortak standartlara göre verilecek.
19. **GitHub Sürümleme ve Otomatik Güncelleme:** Masaüstü uygulaması `electron-updater` üzerinden GitHub Releases ile otomatik güncellenecek; her sürüm Semantic Versioning (`v1.0.0`) etiketiyle yayınlanacak ve geriye dönük uyumlu olacak.

## Açık Bırakmayan Güvenli Kodlama Kuralları (Zero-Vulnerability)
20. **Sıfır Güven (Zero-Trust) ve SQL Injection Koruması:** `tenantId` asla istemcinin gönderdiği düz başlıktan/body'den güvenilerek alınmayacak; yalnızca doğrulanmış JWT/oturum bağlamından okunacak. Tüm veritabanı sorguları parametreli (`prepared statements`) olacak ve her sorguda `WHERE tenant_id = ?` filtresi zorunlu tutulacak.
21. **Webhook İmza Doğrulama ve SSRF Koruması:** Shopify, T-Soft veya pazaryerlerinden gelen tüm webhook istekleri işlenmeden önce HMAC imzasıyla (timing-safe karşılaştırma) doğrulanacak. Dış API istekleri sadece izinli alan adlarına yapılacak; kullanıcıdan gelen doğrulanmamış URL'lere `fetch` atılmayacak.
22. **Girdi Doğrulama, Zaman Aşımı ve Güvenli Hata Yanıtı:** Dışarıdan gelen her veri Zod ile doğrulanacak; tüm dış `fetch` çağrılarında `AbortSignal.timeout` kullanılacak. Dışarıya dönen hata mesajlarında ham stack trace, SQL detayı veya iç sistem bilgisi asla paylaşılmayacak.
23. **XSS ve Sır (Secret) Sızıntısı Koruması:** Arayüzde ham HTML enjeksiyonu (`dangerouslySetInnerHTML`, `innerHTML`) kullanılmayacak; hiçbir API anahtarı, token veya şifre koda sabit (hardcode) yazılmayacak, sadece Cloudflare Secrets veya şifreli depodan okunacak.
24. **KVKK ve Kişisel Veri Minimizasyonu (Sipariş, Depo, Muhasebe):** Sipariş, depo, kargo ve muhasebe modüllerinde açık teslimat adresi, TCKN/VKN, telefon, e-posta gibi kişisel veriler yalnızca işin yürütülmesi için zorunlu olan arka uç işlemlerinde (ör. resmi kargo etiketi üretimi veya e-fatura kesimi) sunucu içinde işlenecek; gereksiz yere listeleme/detay ekranlarına, istemci önbelleğine, loglara veya dışa aktarımlara taşınmayacak ve yetkisiz rollere gösterilmeyecek.

---

## Yeni Sohbet Penceresi Açılış Şablonu
Başka bir sohbet penceresinde yeni bir departman/worker geliştirirken sohbeti şu şablonla başlat:

> Bu projede sadece **`workers/<departman-adi>/`** klasöründen sorumlusun.
> 1. Ekteki `RULES.md` dosyasındaki 24 kurala birebir uy.
> 2. Ekteki `packages/shared-contracts/src/` içindeki tip ve arayüzleri (`IChannelAdapter` / `IAccountingAdapter`, `CanonicalProduct`, `CanonicalOrder`, `QueueEvent`) kesinlikle değiştirmeden kullan.
> 3. Diğer klasörlere dokunma; kendi worker'ın için `package.json`, `wrangler.toml`, mapper katmanı, adaptör implementasyonu ve mock testlerini oluştur.
