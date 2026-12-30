# Proje Geliştirme Kuralları (Anayasa)

Bu dosya, projenin tüm modüllerinde, Cloudflare Worker'larında ve masaüstü uygulamasında zorunlu olarak uyulması gereken kalıcı mühendislik, test, güvenlik ve KVKK kurallarını tanımlar.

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

# Kalıcı Geliştirme, Doğrulama, Test ve Risk Bazlı Kalite Kuralları

Aşağıdaki 14 bölüm, bu projede yapılan tüm mevcut ve gelecekteki geliştirmelerde kalıcı olarak uygulanır. Yukarıdaki 24 temel kuralı tamamlar; hiçbir kuralı zayıflatmaz veya geçersiz kılmaz.

## Bölüm 1. Mevcut Çalışan Sistemi Koruma, Kapsam ve Çoklu Geliştirici Uyumu
- **Kural Okuma Politikası:** Yeni sohbet veya yeni çalışma oturumu başlangıcında `RULES.md` ve `AGENTS.md` dosyalarını oku. Aynı sohbet içinde dosyalar değişmediyse ve kurallar bağlamda mevcutsa her mesajda baştan sona tekrar okuma; değişiklik, bağlam kaybı/özetleme veya tereddüt durumunda tekrar oku. Kuralların tekrar okunmaması uygulanmaması anlamına gelmez; ilgili bölümler gerektiğinde yeniden incelenir.
- **Hedefli İnceleme (Gereksiz Taramayı Engelle):** Her işlemde tüm projeyi sıfırdan inceleme. Önce istenen işlemi, ilgili dosyaları, doğrudan/dolaylı bağımlılıkları, etkilenen ekran/servis/worker modüllerini ve risk seviyesini (**Bölüm 14**) belirle; yalnızca gerekli kapsamda inceleme yap. Gerçekten gerekmedikçe `node_modules`, `dist`, `build`, `release`, `.git`, `.wrangler`, geçici dosyalar, derleme çıktıları ve otomatik oluşturulan dosyaları tarama. Ortak fonksiyonlar, `packages/shared-contracts`, veritabanı, güvenlik ve çoklu modül değişikliklerinde bağımlılık analizini eksiksiz yap.
- **Regresyon ve Veri Koruması:** Mevcut çalışan özellikleri, iş kurallarını, kullanıcı ayarlarını, veritabanı verilerini, bağlantıları ve şifreleme anahtarlarını koru. Gereksiz kod temizliği, mimari değişiklik, dosya taşıma ve yeniden yazma yapma; yalnızca gerekli dosyalarda değişiklik yap. Ortak fonksiyonlarda geriye dönük uyumluluğu koru; manuel ve otomatik işlemleri birlikte değerlendir; bir sorunu düzeltirken başka çalışan alanları bozma; değişiklik öncesi ve sonrası davranışları karşılaştır.
- **Codex ve Diğer Geliştiricilerle Uyumluluk:** Her yeni görevde bilgisayardaki güncel proje dosyalarını esas al; eski sohbet hafızasındaki kodları güncel kabul etme. Başka bir geliştiricinin (ör. Codex veya kullanıcı) yaptığı güncel düzenlemeleri, çalışan testleri ve commit edilmemiş git değişikliklerini geri alma veya üzerine eski sürümleri yazma. Aynı dosyada eşzamanlı değişiklik fark edilirse yazmadan önce güncel içeriği tekrar kontrol et; gerçek çakışma varsa kullanıcıya bildir.

## Bölüm 2. Veritabanı Kontrolleri
- SQL sorgusu yazmadan önce gerçek veritabanı şemasını ve `packages/core-db/migrations/` dosyalarını incele.
- Tablo ve sütun isimlerini kesinlikle varsayma; mevcut projede aynı işlem için kullanılan sorguları kontrol et.
- Gereksiz tablo veya sütun oluşturma.
- Hem yeni kurulumları (sıfırdan tüm migration'lar) hem eski sürümden güncellenen kurulumları (ör. `0001..0004` → `0005..0010`) test et.
- Migration işlemlerinin yarıda kalması, tekrar çalıştırılması (idempotency) ve eşzamanlı çalışması durumlarını kontrol et.
- Veri kaybını engelle; veritabanı hatalarını sessizce yok sayma.
- Daha önce yaşanan `no such column: group_key` gibi şema uyumsuzluklarının otomatik testlerde yakalanmasını sağla.

## Bölüm 3. Güncel Resmi Doküman Kontrolü
Her entegrasyon geliştirmesinde bütün servisleri değil, **yalnızca değişiklikten etkilenen servisin** güncel resmi dokümanını kontrol et:
- T-Soft REST V1 ve Admin API V3
- Korgün ERP
- DHL (MNG)
- HepsiJet
- Trendyol, Hepsiburada, N11
- Cloudflare Workers ve D1
- GitHub Actions ve kullanılan diğer entegrasyonlar

API adresi, istek gövdesi, alan isimleri, veri tipleri, yetkilendirme, versiyon, sayfalama sınırları (ör. T-Soft v3 `page[size]=100`), zorunlu parametreler, limitler, hata kodları veya entegrasyon davranışı değişiyorsa güncel resmi dokümanı mutlaka doğrula. Eski API bilgilerine veya tahminlere dayanarak geliştirme yapma; doğrulanamayan noktaları açıkça bildir. Yazı, renk, CSS, ikon, ekran yerleşimi gibi harici entegrasyonu etkilemeyen düzenlemelerde gereksiz internet araştırması yapma; aynı görev içinde doğrulanmış ve değişmemiş resmi dokümanları gereksiz yere tekrar araştırma.

## Bölüm 4. Gerçek Otomatik Test Altyapısı
- Mevcut `test:labels` regresyon testlerini koru ve geliştir.
- Yalnızca kaynak kodda metin/ifade arayan testlerle yetinme; gerçek uygulama fonksiyonlarını çalıştıran, giriş ve çıkış değerlerini doğrulayan otomatik testler yaz:
  - Birim testleri (`test:unit`)
  - Entegrasyon testleri (`test:integration`)
  - Veritabanı ve eski sürümden güncelleme testleri (`test:database`)
  - Regresyon testleri (`test:regression`)
  - Modül bazlı hızlı testler (`test:tsoft`, `test:orders`, `test:security`, `test:labels`)
  - Eşzamanlı işlem, hata/kesinti, arayüz davranışı ve veri bütünlüğü testleri
- Testlerde projenin gerçek SQL migration dosyalarından (`packages/core-db/migrations/0001..`) oluşturulan izole test veritabanı kullan.
- Cloudflare D1'e özgü davranışları uygun yerel test ortamında doğrula.
- Harici servisleri gerçek API sözleşmelerine uygun yapay yanıtlarla simüle et; test sırasında gerçek ağ çağrılarını teknik olarak engelle.
- Test amacıyla canlı müşteri verilerini, gerçek siparişleri, ürünleri, stokları, fiyatları ve üretim veritabanını asla değiştirme.

## Bölüm 5. Connect ERP ve T-Soft Kalıcı Test Kapsamı
Aşağıdaki iş kuralları kalıcı otomatik testlerle korunur:
- Otomatik stok aktarımı (`drainOutboxToStorefronts`) ve manuel stok aktarımı (`push-model`)
- Liste fiyatı ve indirimli fiyat hesaplamaları, `%0` KDV ve farklı KDV oranları, kuruş/ondalık hassasiyeti
- Sıfır stok ve sıfır fiyat koruması, çoklu depo stok ve fiyat birleştirme (boş/sıfır fiyatın önceki geçerli fiyatı ezmemesi)
- Ürün adı değişiklikleri (`payload_hash`), son stok giriş tarihi (`last_movement_at`)
- Renk ve beden eşleştirmeleri, renk kodu boş olan ürünler, yarım bedenler (`37½`, `37.5` vb.)
- Barkod ve web servis kodları, uzun ürün kodları (30 karakter sınırı + `-COLOR` / `-SIZE` sonek koruması)
- Aynı bedenin iki defa eklenmesinin engellenmesi, aynı barkodun yanlış ürünle eşleşmesinin engellenmesi
- Yeni ürünlerin yalnızca mağaza ayarında seçilen kategoriye açılması, seçim yoksa açılmaması, pasif taslak ürün oluşturma, mevcut ürüne eksik beden ekleme
- Tekil ve toplu varyant onarımı, sağlıklı ürünlere dokunulmaması, ürün görselleri ve kategorilerinin korunması, geri alma (rollback) ve drift koruması
- Mağazalar arası veri izolasyonu (`storefront_product_links`), kuyruk kilidi ve yeniden deneme mekanizması, manuel ve otomatik işlemlerin çakışması (`tsoft_variant_add_locks`)
- Başarısız aktarımın başarılı gösterilmemesi, ana ürün stok toplamının doğruluğu, önceden doğrulanmış stok/fiyat bilgilerinin korunması ve gecikmeli API yanıtlarında yeni değişikliklerin kaybolmaması

## Bölüm 6. Sipariş ve Kargo Kalıcı Test Kapsamı
- Kanal filtreleme, kargo filtreleme, sipariş arama ve sekme geçişleri
- Geç gelen eski API yanıtlarının yeni sonuçları ezmemesi (race-condition koruması)
- Çoklu paketli siparişler, aynı sipariş koduna sahip farklı kanallar, doğru pakete doğru barkod verilmesi
- DHL ve HepsiJet işlemleri; Trendyol, Hepsiburada ve N11 işlemleri; pazaryeri ortak barkodları
- Toplama listeleri (normal & bayi), toplu yazdırma, yazdırma sayaçları, iptal edilen siparişler
- Salt okunur kargo sorgulama (`readOnly: true`), yerel ZPL barkod önizleme ve yazdırma, önbellek temizleme ve yenileme
- Ekran daraltıldığında tablo ve tasarım uyumluluğu (responsive düzen)

## Bölüm 7. Güvenlik ve KVKK Kuralları ve Testleri
Hız optimizasyonu aşağıdaki güvenlik ve KVKK zorunluluklarını hiçbir şekilde kaldıramaz veya zayıflatamaz:
- Firma (`tenant_id`) ve mağaza veri izolasyonu; kullanıcı ve departman yetkileri; JWT ve oturum doğrulaması; bir firma/mağaza verisinin başkasına görünmemesi
- Şifreleme anahtarlarının (AES-GCM) ve yeniden kurulumda mevcut anahtarlar ile verilerin korunması
- Müşteri bilgilerinin gizliliği ve minimizasyonu: gereksiz kişisel veri toplanmaması/saklanmaması; hassas bilgilerin (API anahtarları, şifreler, token'lar, müşteri adı/soyadı/adresi/telefonu/e-postası/TCKN) açık saklanmaması ve hata mesajlarına, loglara, konsol çıktısına, test raporlarına yazılmaması
- Müşteri verilerinin yetkisiz üçüncü taraf API'lere, harici barkod/ZPL servislerine (ör. `api.labelary.com`) veya analiz servislerine gönderilmemesi; ZPL ve barkod önizlemelerinin tamamen yerel çalışması
- SQL Injection, SSRF, XSS, webhook imza doğrulaması, API yetkilendirmesi, izinli API adresleri ve güvenli hata mesajları korumalarının sürdürülmesi
- Testlerde asla gerçek müşteri bilgisi veya hassas veri kullanılmaması
- Yeni bir dış servis entegrasyonu eklenmeden önce hangi verilerin hangi amaçla gönderileceğinin açıkça belirtilmesi
- Veri saklama sürelerinin ve otomatik veri temizliğinin korunması; silinmesi gereken verilerin gerçekten silindiğinin doğrulanması
- Her geliştirmede KVKK ve güvenlik etkisi değerlendirilir: güvenlikle ilgisi olmayan basit görsel değişikliklerde değerlendirme kısa tutulur; güvenliği etkileyen değişikliklerde ilgili tüm güvenlik testleri eksiksiz çalıştırılır.

## Bölüm 8. Her Hataya Kalıcı Test Ekleme Zorunluluğu ve Hızlı Hata Düzeltme Sırası
Tespit edilen her hata için şu sıra uygulanır:
1. Hatanın gerçek kök nedenini tespit et.
2. İlgili kodu ve bağımlılıklarını incele.
3. Hatayı mevcut kod üzerinde yeniden oluştur.
4. Hatayı yakalayan kalıcı otomatik regresyon testini yaz.
5. Testin hatalı kodda başarısız olduğunu doğrula.
6. En küçük gerekli kod değişikliğiyle hatayı düzelt.
7. Yeni testin başarılı olduğunu doğrula.
8. Değişikliğin risk seviyesine göre **Bölüm 14** kapsamındaki ilgili testleri çalıştır (sürüm/deploy öncesinde tüm testleri eksiksiz çalıştır) ve yeni testi kalıcı olarak projede bırak.

Gereksiz alternatif çözümler üretme; çalışan sistemi sebepsiz yeniden tasarlama; ilgisiz dosyalarda refactoring yapma; basit bir sorun için tüm modülü yeniden yazma; kaynak kesinleşmeden rastgele kod değişikliği yapma. Testleri geçirmek için mevcut testleri silme, atlama, devre dışı bırakma, kontrol şartlarını zayıflatma veya hatalı davranışı doğru kabul ederek beklenen sonucu değiştirme.

## Bölüm 9. Hata ve Kesinti Senaryoları
İlgili işlevlerde şu durumlar mutlaka test edilir:
- İnternet bağlantısının kesilmesi ve API zaman aşımı (`AbortError`)
- HTTP `400`, `401`, `403`, `404`, `409`, `422`, `429` ve `5xx` hataları
- Boş, eksik veya geçersiz API yanıtları
- Aynı işlemin tekrar gönderilmesi, iki işlemin aynı anda çalışması, manuel ve otomatik işlemlerin çakışması
- İşlem sırasında uygulamanın kapanması / yarıda kalması, veritabanı yazma hatası
- Kısmen başarılı toplu işlemler, API'nin kabul edip yanıtın ulaşmaması, API verilerinin gecikmeli güncellenmesi
- Sayfalama sırasında ikinci veya sonraki sayfanın hata vermesi
- Eksik kullanıcı yetkileri, eski veritabanı yapısından yeni sürüme geçiş

Başarısız, eksik veya doğrulanamamış işlemler kesinlikle başarılı gösterilmez.

## Bölüm 10. Tek Komutla ve Modül Bazında Kontrol Komutları
Proje kök `package.json` komutları korunur ve aşağıdaki standartla çalıştırılır (Windows PowerShell'de `npm.cmd`):
- `npm.cmd run test:unit` — Birim testleri (fiyat, KDV, renk/beden, kargo/toplama listesi, güvenlik, ZPL, sanitizer)
- `npm.cmd run test:database` — Gerçek SQLite migration (`0001..0010`), eski sürümden yükseltme, idempotency, kilit ve şema korumaları
- `npm.cmd run test:integration` — Gerçek SQLite + çevrimdışı mock API entegrasyon, kesinti ve hata matrisi testleri
- `npm.cmd run test:tsoft` — Yalnızca T-Soft & Connect ERP varyant onarım/aktarım modül testleri
- `npm.cmd run test:orders` — Yalnızca Sipariş, Kargo & ZPL modül testleri
- `npm.cmd run test:security` — Yalnızca Güvenlik, Yetki & KVKK modül testleri
- `npm.cmd run test:labels` — Mevcut kargo/ZPL/KVKK/regresyon kontrol paketi
- `npm.cmd run test:regression` — Kalıcı regresyon test paketi (`test:labels` + T-Soft/ERP regresyonları)
- `npm.cmd run test:all` — Tüm otomatik test paketleri (tekrarsız, hızlı hata durdurmalı)
- `npm.cmd run typecheck` — Tüm çalışma alanlarında strict TypeScript kontrolü
- `npm.cmd run build:desktop` — Masaüstü üretim derlemesi
- `npm.cmd run verify` — `test:all` + `typecheck` + `build:desktop` tam doğrulama kapısı

Herhangi bir test başarısız olduğunda komut sıfır olmayan çıkış kodu döner. Testler tekrarlanabilir, bağımsız ve canlı verilerden tamamen izoledir.

## Bölüm 11. GitHub Actions ve Sürüm Güvenliği
- `.github/workflows/release.yml` içindeki mevcut derleme, otomatik güncelleme (`electron-updater`), GitHub Secrets, sürüm numaralandırma ve release adımları korunur.
- Yayınlama ve worker deploy adımlarından önce `verify` işinde `npm run test:all` ve `npm run typecheck` çalıştırılır; kritik testler başarısızsa hatalı sürümün yayınlanması engellenir.
- Testler hem Windows hem Linux (GitHub Actions `ubuntu-latest`) ortamlarında uyumlu çalışır ve canlı servislere veri yazmaz.
- Gereksiz bağımlılık eklenmez ve mevcut bağımlılıklar sebepsiz güncellenmez.

## Bölüm 12. Her Geliştirme Sonrasında Kontrol ve Raporlama
Rapor uzunluğu işlemin kapsamına göre ayarlanır; gereksiz giriş, uzun teknik açıklama ve tekrarlar yazılmaz:
- **Küçük işlemlerde (kısa rapor):** Yapılan işlem, değiştirilen dosya, test sonucu, deploy veya yeni sürüm gereksinimi, varsa sorun.
- **Kritik işlemlerde (eksiksiz ama öz rapor):** Düzeltilen hata, uygulanan çözüm, değiştirilen dosyalar, etkilenen modüller, eklenen testler, başarılı ve başarısız test sayıları, önceki çalışan alanların durumu, KVKK ve güvenlik kontrolü, kullanılan resmi dokümanlar, devam eden riskler, test edilemeyen alanlar, deploy/migration/yeni sürüm gereksinimi.

Yalnızca `typecheck` veya mevcut testlerin geçmesine dayanarak "hiçbir sorun yok", "sıfır regresyon" veya "tüm sistem sorunsuz" denmez. Test edilmeyen alanlar başarılı gösterilmez; doğrulanmayan işlemler tamamlanmış bildirilmez; doğrulanan ve doğrulanamayan alanlar ayrı ayrı belirtilir.

## Bölüm 13. İlk Kurulum ve Kalıcı Altyapı Referansı
Bu kuralların ve modüler test altyapısının ilk kurulumu proje genelinde tamamlanmıştır (`scripts/tests/`, `package.json`, `.github/workflows/release.yml`, `RULES.md`, `AGENTS.md`). Sonraki geliştirmelerde ilk kurulum adımları sıfırdan tekrarlanmaz; mevcut test altyapısı korunur, **Bölüm 14**'teki risk bazlı test kapsamına göre çalıştırılır ve yeni özellikler/hatalar eklendikçe genişletilir.

## Bölüm 14. Hızlı Geliştirme ve Risk Bazlı Test Kuralları
Test kapsamı değiştirilen dosya sayısına göre değil; değişikliğin **gerçek işlevsel etkisine, bağımlılıklarına ve riskine** göre belirlenir.

### A. Çok Düşük Risk — Doküman ve Metin
- **Kapsam:** Açıklama değişiklikleri, yazım hataları, kullanıcıya gösterilen basit metinler, Markdown dosyaları ve teknik doküman düzenlemeleri.
- **Kontroller:** İlgili dosyanın doğruluğu, anlam/içerik bütünlüğü, bağlantı/biçim kontrolü ve iş mantığının etkilenmediğinin doğrulanması. Kural veya güvenlik talimatları değişiyorsa önceki ve sonraki zorunluluklar karşılaştırılır.
- **Kısıt:** Yalnızca doküman değişikliklerinde gereksiz `typecheck`, Worker testi ve üretim derlemesi çalıştırılmaz.

### B. Düşük Risk — Görsel Düzenlemeler
- **Kapsam:** CSS, renk, ikon, buton görünümü, yazı boyutu, tablo genişliği, ekran yerleşimi ve responsive düzenlemeler.
- **Kontroller:** İlgili ekran ve bileşenler, dar/geniş ekran uyumluluğu, ortak CSS kullanılıyorsa etkilenen diğer ekranlar ve gerekirse ilgili paketin `typecheck` kontrolü.
- **Kısıt:** İş mantığı etkilenmiyorsa tüm Worker ve entegrasyon testleri çalıştırılmaz.

### C. Orta Risk — Modül İçi İşlemler
- **Kapsam:** Arama, filtreleme, sıralama, sayfalama, form işlemleri, listeleme, önbellek ve ekran içi kullanıcı etkileşimleri.
- **Kontroller:** İlgili modül testleri (`test:unit`, `test:orders`, `test:tsoft` vb.), ilgili paketin `typecheck` kontrolü, değişen davranışın regresyon testleri, etkilenen ortak bileşenlerin kontrolü ve gerekliyse entegrasyon testi.
- **Yükseltme Kuralı:** Filtreleme veya önbellek değişikliği yanlış müşteri, sipariş, paket, barkod veya firma verisi gösterilmesine neden olabilecekse **Yüksek Risk (D)** olarak değerlendirilir.

### D. Yüksek Risk — Kritik İşlemler
- **Kapsam:** ERP, T-Soft, Korgün, stok, fiyat, KDV/finansal hesaplamalar, varyant, ürün aktarımı, sipariş, kargo, barkod, yazdırma, fatura, pazaryeri entegrasyonları, veritabanı ve migration, outbox/kuyruk, eşzamanlı işlemler, `shared-contracts`, kullanıcı/departman yetkileri, kimlik doğrulama, KVKK, güvenlik, şifreleme, firma ve mağaza izolasyonu, otomatik veri temizliği, kurulum/güncelleme sistemi ve çoklu modül ortak fonksiyonları.
- **Kontroller:** İlgili tüm modül ve regresyon testleri, gerçek migration şemasıyla `test:database`, `test:integration`, `test:security` (KVKK/güvenlik), manuel ve otomatik işlemlerin birlikte testi, bağlantı kopması/hata senaryoları, ilgili güncel resmi doküman doğrulaması, etkilenen paketlerin `typecheck` kontrolü ve mevcut çalışan özelliklerin korunması.
- **Geniş Etki:** Etki alanı genişse, birden fazla kritik modül etkileniyorsa veya risk kesin belirlenemiyorsa `npm.cmd run verify` çalıştırılır.

### E. Release ve Deploy Öncesi
- Her sürüm, release ve deploy öncesinde `npm.cmd run verify` (`test:all` + tüm paketlerde `typecheck` + `build:desktop`) eksiksiz çalıştırılır.
- Veritabanı uyumluluğu, KVKK/güvenlik kontrolleri ve mevcut özelliklerin regresyon koruması doğrulanır.
- Başarısız test veya kritik hata varsa yayınlanmaz. Kullanıcı açıkça istemeden canlı deploy, `git push`, sürüm numarası değişikliği veya release yapılmaz.

### F. Hız, Test Tekrarını Önleme ve Bağlantı Kesintisi Kuralları
- **Test Tekrarını Önleme:** Aynı görev içinde her dosya değişikliğinden sonra tüm testleri çalıştırma; bağlantılı düzenlemeleri birlikte tamamlayıp önce ilgili testleri çalıştır. `test:all` veya `verify` içinde zaten çalışan testleri sebep olmadan ayrıca tekrarlama. Başarısız testleri düzelttikten sonra ilgili testleri tekrar çalıştır; son kod değişikliğinden sonra gerekli testlerin güncel kod üzerinde geçtiğini doğrula (önceki kodda geçen testi yeni kodda geçmiş sayma). Tam doğrulama gerekiyorsa tüm düzenlemeler bittikten sonra çalıştır.
- **Güvenli Paralellik:** Birbirinden bağımsız testleri ve işlemleri güvenli olduğunda paralel çalıştır; aynı veritabanını, dosyayı, portu veya ortak test durumunu kullanan işlemleri kontrolsüz paralel çalıştırma.
- **Gereksiz Beklemeleri Önleme:** Kullanıcının açıkça yetkilendirdiği güvenli işlemler için tekrar tekrar onay isteme. Tamamlanmış görevleri yeniden yapma; dosyayı değiştirmeden önce güncelliğini kontrol et ama değişmemiş dosyayı defalarca okuma. Gereksiz terminal komutu, paket kurulumu, bağımlılık güncellemesi ve tam derleme yapma. Aynı hatada başarısız yöntemi sonsuz döngüde tekrarlama.
- **Bağlantı / Dosya Erişimi Kesintisi:** Kesinti olursa gecikmeden kullanıcıya bildir; erişemediğin dosyaları değiştirmiş gibi davranma; tamamlanan ve yarım kalan işlemleri belirt. Bağlantı geri geldiğinde güncel dosyaları kontrol edip kaldığın yerden devam et; kesintiden önce tamamlananları gereksiz yere tekrarlama.
- **Kalite Kırmızı Çizgisi:** Hız kazanmak uğruna güvenlik, KVKK, veri bütünlüğü ve gerekli regresyon kontrolleri asla atlanmaz.

### G. Kuralların Kalıcılığı
- Bu 14 bölüm ve yukarıdaki 24 temel kural kalıcıdır; yeni sohbetlerde ve tüm sonraki geliştirmelerde otomatik olarak geçerlidir.
- Mevcut testlerin, KVKK/güvenlik kurallarının ve iş kurallarının zamanla silinmesi veya zayıflatılması yasaktır.

---

## Yeni Sohbet Penceresi Açılış Şablonu
Yeni bir sohbette veya farklı bir modül/worker geliştirirken sohbeti şu kurallarla başlat:

> Bu projede çalışmadan önce **`RULES.md`** (24 Temel Kural + 14 Bölüm) ve **`AGENTS.md`** dosyalarını oku ve birebir uygula.
> 1. Bilgisayardaki güncel dosyaları esas al; yalnızca görev kapsamındaki dosyalarda çalış; mevcut çalışan özellikleri, veritabanını, şifreleme anahtarlarını ve `packages/shared-contracts/src/` sözleşmelerini koru.
> 2. SQL yazmadan önce `packages/core-db/migrations/` şemasını (**Bölüm 2**), entegrasyon değişikliğinde yalnızca ilgili servisin güncel resmi dokümanını (**Bölüm 3**) doğrula.
> 3. Risk seviyesine göre **Bölüm 14** test kapsamını uygula (sürüm/deploy öncesi `npm.cmd run verify`).
> 4. Geliştirme sonunda **Bölüm 12** rapor formatıyla doğrulanan ve doğrulanamayan alanları şeffaf biçimde bildir; açık talep olmadan deploy, `git push` veya sürüm değişikliği yapma.
