# Siparişler ve Connect ERP denetimi | 29 Aralık 2026, 20.00 Türkiye saati

**Yayın kararı — Kritik bulguları ve başarısız doğrulamayı kapatmadan yeni dağıtım önermiyorum.** 23 bulgu var. Bunların 4’ü kritik, 13’ü yüksek, 5’i orta, 1’i düşük öncelikli. Kod konumları 6ced3c2 üzerine kaydedilmemiş yerel değişiklikleri de içeren çalışma ağacına aittir. Satırlar değişirse işlev adını esas al.

## Gemini için uygulama sırası

1. Önce 17 ile doğrulama sistemini düzelt. Hiçbir testi atlama. Sonra 1–4 için mevcut hatayı üreten çevrimdışı testleri ekle ve düzeltmeden önce başarısız olduklarını göster.
2. Veri bütünlüğünü 10–12, izin ve mahremiyeti 14–16 ile tamamla. Ardından 5–6 ve 21’i birlikte ele al. N11 dışındaki taşıyıcıları değiştirme. Kimlik doğrulamasını kaldırma.
3. Sipariş kapsamı için 8–9, 13, 19–20 ve 23’ü, toplama ve yazdırma için 7, 18 ve 22’yi çalış. **Numara eşleştirmesi aşağıdaki dizine göre yapılmalı.**
4. Her madde için küçük ayrı değişiklik yap. Gerçek modülü çağıran kalıcı test ekle. Hata, doğru kayıt, yanlış firma, tekrar ve kesinti durumlarını kapsa. Testler sentetik ve çevrimdışı olsun. Kaynakta metin aramak tek başına yeterli değildir. Çalışan KVKK ve paket doğrulama kontrolleri zayıflatılmasın.
5. İlgili komutlara ek olarak değişen paketlerin tip kontrolünü çalıştır. Arayüz maddelerinde sahte yazıcı ve iki oturumlu bileşen testi ekle. Komutlarda && ile ayrılan adımları Windows PowerShell 5’te ayrı çalıştır. Birleştirmeden önce bağımsız tam kontrol için `npm.cmd run verify` gerekli. Kullanıcının ayrıca onayı olmadan dağıtım, push, canlı yazma veya gerçek baskı yapma.

## Doğrulama özeti

- `npm.cmd run verify` **başarısız**. 145 test geçti, A1 hata verdi. Zincir durdu. Geri kalan T-Soft fiyat testlerinin 25’i ayrı çalıştırmada geçti. Değişmemiş kaynak ve testlerle toplam **170 başarılı, 1 başarısız**. Regresyon çalıştırıcısının üç alt paketi bu sayılara dahil.
- Birim 8/8, veritabanı 6/6, entegrasyon 3/3, sipariş 5/5, paket 26/26, İK 4/4, güvenlik 6/6, kargo 30/30, ZPL 46/46, varyant 11/12, fiyat 25/25.
- Ayrı çalıştırılan `npm.cmd run typecheck` yedi pakette ve `npm.cmd run build:desktop` Vite ile Electron’da başarılı. Vite ana paketin 500 kB uyarı sınırını aştığını bildirdi. Test amaçlı Electron penceresindeki CSP uyarısı üretim paketi için kanıt sayılmadı.
- SQLite, sahte SOAP, N11 ve DHL yanıtlarıyla bağımsız deneyler yapıldı. Geçici deneyler proje testlerine kaydedilmedi. 17’deki bellek deneyi resmi geçme sayısına dahil edilmedi.
- Electron’da sanal baskı ile DHL, HepsiJet, Trendyol ve Hepsiburada örneklerinde Code128 ve DataMatrix okundu. Yanlış ve kırpılmış örnekler engellendi. İki oturumda ikinci paket, yeşil tik, iptal, kayıt hatası ve sıfırlama kontrolü geçti. A5 işareti ayrı akıştır.
- Onarımda seçici uygulama, çoklu mağaza, geri alma, sonradan değişmiş kaydı reddetme, aynı beden kilidi, kategori 835 ve belirsiz POST testleri geçti. %0 KDV ve geçerli indirim senaryolarının geçmesi bozuk kaynak verisini güvenli yapmıyor.

## Bulgu dizini

1. **Kritik** — Eski ERP çekimi yeni stok ve fiyatı ezebiliyor
2. **Kritik** — Geçersiz miktar, KDV ve fiyat geçerli sayı oluyor
3. **Kritik** — Aynı depo iki kez toplanıyor
4. **Kritik** — Salt okunur kargo sorgusu N11 siparişi onaylayabiliyor
5. **Yüksek** — N11 takip ve kampanya kodları karışıyor
6. **Yüksek** — DHL’in doğruladığı gönderi kimliği masaüstüne ulaşmıyor
7. **Yüksek** — A5 listesi eksik ürünleri bir adet sayıyor
8. **Yüksek** — Sipariş sayfaları eksik kaldığında sonuç tam görünüyor
9. **Yüksek** — N11 yeni basılan gönderi önbellekte kaybolabiliyor
10. **Yüksek** — Sadece beden veya renk değişirse ERP kaydı eski kalıyor
11. **Yüksek** — Hatalı bir depo yanıtı diğer depoların stoklarını eksiltebilir
12. **Yüksek** — Kuyrukta eski iş yeni işin sonucunu değiştirebilir
13. **Yüksek** — İptallerin bir kısmı aramada bile bulunamıyor
14. **Yüksek** — Kargo tanılama çıktısı ham müşteri verisi taşıyabiliyor
15. **Yüksek** — Etiket temizliği raporun açılmasına bağlı
16. **Yüksek** — Genel Bakış yetkisi sipariş yazma yollarına da geçiyor
17. **Yüksek** — Tam doğrulama eski geçiş sayısında duruyor
18. **Orta** — A5 kayıt başarısızlığı başarı olarak gösteriliyor
19. **Orta** — Satış siparişlerinde tarih kapsamı ve toplam yanıltıcı
20. **Orta** — Geç dönen satış sorgusu güncel listeyi ezebiliyor
21. **Orta** — Barkod hatasında pencere kendiliğinden kapanıyor
22. **Orta** — A5 listesi 250 paket sınırını kullanıcıya bildirmiyor
23. **Düşük** — İptal satırlarının sağlayıcısı sabit T-Soft

## Kanıt, düzeltme ve kabul testleri

### 1. Kritik — Eski ERP çekimi yeni stok ve fiyatı ezebiliyor

**Konum**  `workers/erp-connect/src/delta-engine.ts:119–141,185–209,264–297,410`; `workers/erp-connect/src/index.ts:540,2845` • runErpConnectionSync

**Kanıt ve etki**  SQLite deneyinde ilk isteği 2 stokla beklettim. İkinci istek 9 yazdı. İlkini serbest bırakınca son stok 2 oldu. Aynı koşulsuz UPSERT fiyatları da yazıyor.

**Düzeltme**  Firma ve bağlantı başına manuel ve zamanlanmış çekime ortak, süreli tek sahiplik ve artan sürüm ver. Yazma, sıfırlama, kuyruk ve son durum adımlarında sahipliği doğrula. Eski işin yeni sürümü geri almasını engelle.

**Kalıcı test ve kabul**  İki yanıtı ters sırada bitir. En yeni kabul edilen stok ve fiyat kalsın, eski olay gönderilmesin. Süresi bitmiş kilit kurtarılsın, farklı mağazalar engellenmesin.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 2. Kritik — Geçersiz miktar, KDV ve fiyat geçerli sayı oluyor

**Konum**  `workers/erp-connect/src/adapters/korgun-soap.ts:72–94,356–373`; `workers/erp-connect/src/delta-engine.ts:82–104,210–246` • normalizeRecord, pickPriceMinor

**Kanıt ve etki**  Gerçek delta motorunda TRY ile sınandı. Önce stok 6, KDV %10 ve fiyat 40 TL idi. ERR2, N/A ve 1x girişleri başarılı sayıldı. SQLite’a sırasıyla 0, %0 ve 1 TL yazıldı. parseFloat kısmi metni kabul ediyor.

**Düzeltme**  Sayıyı tüm metin üzerinden ve alanın geçerli biçimiyle doğrula. Boş, bozuk ve açıkça sıfır değerlerini ayır. Hatalı satırı karantinaya al, önceki değerleri koru ve eksik ürün sıfırlamasının dışında tut. Kısmi hatayı bildir.

**Kalıcı test ve kabul**  Üç bozuk alanı ayrı ayrı ve birlikte dene. Hatalı kayıt kuyruğa gitmesin. Gerçek %0 KDV, 0 stok, 1.250,50 ve 1250.50 doğru çalışsın.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 3. Kritik — Aynı depo iki kez toplanıyor

**Konum**  `apps/desktop/src/components/ConnectPage.tsx:1284–1300`; `workers/erp-connect/src/index.ts:373`; `workers/erp-connect/src/adapters/korgun-soap.ts:147–166,917–949` • fetchKorgunInventory

**Kanıt ve etki**  Aynı lokasyonu iki kez girdim. Gerçekte 6 olan stok 12 yazıldı. Form ve sunucu sadece boşlukları temizliyor. SOAP parametresi lokasyona bağlanmazsa farklı lokasyonlar da aynı sorguyu üretebilir.

**Düzeltme**  UI ve sunucuda kodları normalleştirip tekilleştir. Eski ayarlar okunurken de koru. Çoklu depoda lokasyon parametresinin gerçekten bağlandığını doğrula. Aynı istek gövdesini tekrar toplama.

**Kalıcı test ve kabul**  01, 01 için tek çağrı ve stok 6, 01 ve 02 için 6+4=10 bekle. Tanınmayan depo parametresinde otomatik aktarımı durdur. Baştaki sıfırları koru.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 4. Kritik — Salt okunur kargo sorgusu N11 siparişi onaylayabiliyor

**Konum**  `workers/orders-hub/src/index.ts:547–560,669–690,2244`; `workers/orders-hub/src/adapters.ts:1449–1491,1656–1669` • aggregateLiveOrders, approveN11CreatedPackages

**Kanıt ve etki**  Hafta içi, ayar satırı yokken ve önbellek boşken sentetik GET /internal/cargo-query, paketleri getirirken N11 /rest/order/v1/update adresine Picking durumuyla PUT üretti. Hedef çözülmeden önce tüm aktif kanallar taranıyor. Ayar okuma hatası da true dönüyor.

**Düzeltme**  Onayı okuma yolundan çıkar. Yalnız yetkili operasyon veya ayrı iş açıkça etkinleştirdiğinde çalıştır. Ayar okuma hatasında yazma. Sorgu ve otomatik onay önbelleğini ayır.

**Kalıcı test ve kabul**  Soğuk önbellek, başka kanal, eksik paket, kapalı ayar ve DB hatasında sipariş değiştiren çağrı sayısı sıfır olsun. Yetkili normal onay hafta içi çalışsın, hafta sonu çalışmasın.

**Komut**  `npm.cmd run test:orders`

### 5. Yüksek — N11 takip ve kampanya kodları karışıyor

**Konum**  `workers/orders-hub/src/adapters.ts:1573–1579`; `workers/orders-hub/src/carrierLabels.ts:492–508,629–649` • mapN11, dhlOrderIdentity

**Kanıt ve etki**  İki alan doluyken cargoSenderNumber trackingNumber oluyor. DHL marketPlaceSaleCode bu alandan kuruluyor. N11 belgesinde kampanya kodu cargoTrackingNumber. İkinci numara sonradan sorguda kullanılsa da oluşturma yolu ayrı.

**Düzeltme**  Paket, gönderi, kampanya ve DHL referansını ayrı taşı. N11 oluşturma yolunda geçerli kampanya kodunu kullan. Belirsizse yeni gönderi açma. Eski referansı değiştirmeden önce gönderi varlığını doğrula.

**Kalıcı test ve kabul**  İki farklı kod, tek alan, eksik kod, aynı siparişin iki paketi ve Shipped örneğinde giden gövdeyi doğrula. Kargoya verilmiş pakete yeni kayıt açılmasın. Trendyol ve T-Soft değişmesin.

**Komut**  `npm.cmd run test:orders && npm.cmd run test:labels`

### 6. Yüksek — DHL’in doğruladığı gönderi kimliği masaüstüne ulaşmıyor

**Konum**  `workers/orders-hub/src/index.ts:1802–1830`; `apps/desktop/src/utils/zplRenderer.ts:45–96,2561–2589` • cargo-label, buildZplRenderOptionsForLabel

**Kanıt ve etki**  24. senaryonun bellek kopyasında Code128 alanına yalnız DHL shipmentId koydum. Worker 200 verdi. Gerçek masaüstü hedef listesinde yalnız takip ve parça kodu vardı. Eşleşmeyi sağlayan üçüncü kimlik kayboldu. Bu, açık kalan gerçek siparişin kesin teşhisi değildir.

**Düzeltme**  Sunucunun seçili paket için doğruladığı shipmentId değerini sözleşmede ayrı ilet. Önizleme ve baskıda aynı doğrulanmış küme kullanılsın. İlk kısmi yanıtta durmak yerine çelişmeyen kimlikleri doğrula. Çok parçayı ve çelişkili yanıtı reddet.

**Kalıcı test ve kabul**  Üç farklı kimliği sırayla tek barkod yap. Doğru tek blok önizlenip basılsın. Önek, son altı hane, düz yazı, yabancı paket ve iki farklı eşleşen blok reddedilsin. Eski önbellek ve yenileme ayrı sınansın.

**Komut**  `npm.cmd run test:orders && npm.cmd run test:labels`

### 7. Yüksek — A5 listesi eksik ürünleri bir adet sayıyor

**Konum**  `workers/orders-hub/src/index.ts:2398–2418`; `workers/orders-hub/src/picklist.ts:104–114,138–139,174–180,208–209`; `apps/desktop/src/components/OrdersPage.tsx:623–629` • buildNormalPicklist, buildBayiPicklist

**Kanıt ve etki**  Boş ürün satırıyla gerçek liste üreticisi sipariş numarasını barkod, miktarı 1 yaptı. Paket yazdırılacaklar dizisinde kaldı. T-Soft detay hatası boş diziye çevriliyor. Amazon adaptörü de boş items döndürüyor.

**Düzeltme**  Eksik detaylı paketleri ayrı göster, doğrulanana kadar baskı ve işaretleme dizilerine ekleme. Ürün barkodu yerine sipariş kodu üretme. Yeniden denemeyi paket bazında yap.

**Kalıcı test ve kabul**  503, boş detay, iki gerçek ürün ve bayi senaryosunu dene. Baskı listesinde ve işaretleme isteğinde sadece doğrulanmış paketler bulunsun. Ürün adedi tam eşleşsin.

**Komut**  `npm.cmd run test:orders`

### 8. Yüksek — Sipariş sayfaları eksik kaldığında sonuç tam görünüyor

**Konum**  `workers/orders-hub/src/adapters.ts:773–820,1043–1109,1342–1369,1517–1545,1620–1654,1661–1681,1762–1824`; `workers/orders-hub/src/index.ts:1307` • kanal adaptörleri

**Kanıt ve etki**  N11 Picking ikinci sayfaya 503 verdiğimde uyarı gelmedi. Shipped toplam iki sayfa bildirirken yalnız ilk sayfa istendi. Onay sonrası Picking ilk sayfası diğerlerini değiştiriyor. Trendyol ve HB’de sabit sayfa sınırları, T-Soft’ta limit, Amazon’da işlenmeyen NextToken var.

**Düzeltme**  Her kanalın belgeli devam anahtarını kullan. İşlem bütçesi aşılırsa devam imleci ve eksik sonuç uyarısı ver. Yarım yanıtı tam önbelleğe yazma. Yenileme sonrası tüm sayfaları paket anahtarıyla birleştir.

**Kalıcı test ve kabul**  İkinci sayfa 503, boş ara sayfa, tekrarlanan imleç, altıncı sayfa, Shipped 51. kayıt ve onay sonrası ikinci sayfa sınansın. Eksik sonuç asla tam sayı gibi gösterilmesin.

**Komut**  `npm.cmd run test:orders`

### 9. Yüksek — N11 yeni basılan gönderi önbellekte kaybolabiliyor

**Konum**  `workers/orders-hub/src/adapters.ts:446,1681–1702,1834–1864`; `workers/orders-hub/src/index.ts:675–690` • fetchOrdersForChannel

**Kanıt ve etki**  Önce basılmış referans olmadan sorguladım. Yeni takip listesiyle tekrar çağrıda 0, zorunlu yenilemede 1 kayıt döndü. 30 saniyelik anahtar, sonuçları etkileyen paket ve eski sipariş kümelerini içermiyor.

**Düzeltme**  Ham kanal sayfasını saklayıp paket filtrelerini istek başına uygula veya firma, kanal, işlem ve referans sürümüyle anahtarla. Basma, geri alma ve paketlemede geçersiz kıl.

**Kalıcı test ve kabul**  Aynı süreçte 0→1→0 geçişi yenilemesiz gerçekleşsin. Yalnız yeni paket anahtarı, eski kayıt, başka firma ve benzer son hane senaryolarını koru.

**Komut**  `npm.cmd run test:orders`

### 10. Yüksek — Sadece beden veya renk değişirse ERP kaydı eski kalıyor

**Konum**  `workers/erp-connect/src/delta-engine.ts:248–264,269–297` • runErpConnectionSync

**Kanıt ve etki**  SQLite üzerinde aynı barkodun renk ve bedenini RED/40’tan BLUE/41’e değiştirdim. Başarılı sonuç dönmesine rağmen ilk değerler kaldı. Özet anahtarında ürün kodu, renk, beden ve para birimi bulunmuyor.

**Düzeltme**  Değişiklik tespitini tüm kalıcı iş alanlarına genişlet. Yapısal değişikliği fiyat hareketinden ayır, ürün bağlantılarını yeniden doğrula. Onaysız yeni beden oluşturma.

**Kalıcı test ve kabul**  Yalnız renk, beden, ürün kodu veya para birimi değiştiğinde kayıt güncellensin. Aynı veri tekrar geldiğinde yeni olay çıkmasın. Kategori 835 ve özel kategori tercihleri korunsun.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 11. Yüksek — Hatalı bir depo yanıtı diğer depoların stoklarını eksiltebilir

**Konum**  `workers/erp-connect/src/adapters/korgun-soap.ts:430–446,922–950`; `workers/erp-connect/src/delta-engine.ts:356–410` • invokeKorgunOperation, runErpConnectionSync

**Kanıt ve etki**  Envelope olan ama satırları okunamayan yanıt boş liste olarak kabul ediliyor. Başka depo eşik kadar satır verirse sadece eksik depoda bulunan ürünleri sıfırlama koşulu sağlanıyor. Aynı barkodun kısmi toplamı da tam stok sanılabilir. Kod akışı bulgusu.

**Düzeltme**  Her deponun şema, satır ve tamamlanma bilgisini ayrı doğrula. Eksik turda stok azaltma ve yok sayarak sıfırlama yapma. Gerçek, doğrulanmış boş envanteri ayrı ele al.

**Kalıcı test ve kabul**  A deposu eşik üstünde, B bozuk veya kesik olduğunda B’ye özel ve ortak stoklar korunmalı. Tüm depolar geçerli olduğunda gerçek sıfır, eşik ve yeni ürün çalışmalı.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 12. Yüksek — Kuyrukta eski iş yeni işin sonucunu değiştirebilir

**Konum**  `workers/erp-connect/src/outbox-drainer.ts:611–620,696–736,2457–2481` • drainOutboxToStorefronts

**Kanıt ve etki**  Beş dakikayı geçen processing satırı tekrar pending oluyor. Yeni iş satırı aldıktan sonra ilk iş yalnız satır kimliğiyle sent veya pending yazabiliyor. Eski satırları superseded yapan sorguda da sahiplik şartı yok. Kod akışı bulgusu.

**Düzeltme**  Satır bazlı sahiplik belirteci ve süre ekle. Sonuç, yeniden deneme ve süre uzatma işlemlerini durum ve belirteçle koşullandır. Aynı barkodun eski sürümünü dış yazımdan önce kontrol et. Belirsiz başarıda tekrar göndermeden önce oku.

**Kalıcı test ve kabul**  Sanal saatle ilk işi beş dakika beklet, ikinci iş devralıp tamamlasın. İlk işin geç sonucu sıfır satır değiştirsin. Farklı mağaza sonuçları ve tekrar deneme sayısı korunsun.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 13. Yüksek — İptallerin bir kısmı aramada bile bulunamıyor

**Konum**  `workers/orders-hub/src/index.ts:938,968–984,1120,1220,1271,1298–1307` • /internal/report

**Kanıt ve etki**  401 açık sentetik iptalde 200 görünür kayıt ve 400 görülmemiş kayıt döndü. 201. ve 401. kayıt tam kodla bulunamadı. SQL önce 400, ekran önce 200 alıp sonra arıyor. hasMore sabit false.

**Düzeltme**  Aramayı ve aktiflik koşullarını limitten önce uygula. Toplam ve görülmemiş sayılarını tüm kapsamdan al. Kararlı tarih ve kimlik sıralamasıyla devam sayfası ver. İki iş günü temizliğini tüm kayıtlara uygula.

**Kalıcı test ve kabul**  401 kaydın tamamına erişilebilsin. 201 ve 401 tek sonuç versin. Görüldü, silindi, hafta sonu ve aynı siparişin farklı paketleri sınansın.

**Komut**  `npm.cmd run test:orders`

### 14. Yüksek — Kargo tanılama çıktısı ham müşteri verisi taşıyabiliyor

**Konum**  `workers/orders-hub/src/adapters.ts:1146,1419,1434`; `workers/orders-hub/src/carrierLabels.ts:596,994`; `apps/desktop/src/components/OrdersPage.tsx:1266,1292` • cargo-query ve kopyalama

**Kanıt ve etki**  Etiket veya DHL sipariş yanıtının ilk 500–1200 karakteri iz kaydına alınıyor. Arayüz tüm izi panoya kopyalıyor. İçerik kesmek kişisel veriyi ayıklamıyor. Harici servise otomatik sızıntı kanıtı yok.

**Düzeltme**  Sunucuda izinli tanılama alanları üret. Ham ZPL, adres, ad, telefon, kimlik bilgisi, sır ve gereksiz tanımlayıcıları çıkar. Kopyalama ve hata yollarında aynı güvenli nesneyi kullan.

**Kalıcı test ve kabul**  Sentetik ad, telefon, token ve ZPL işaretleri yerleştir. Başarı ve hata halinde API izi, pano ve günlüklerde hiçbiri bulunmasın. Etiket baskı içeriği değişmesin.

**Komut**  `npm.cmd run test:security && npm.cmd run test:orders && npm.cmd run test:database`

### 15. Yüksek — Etiket temizliği raporun açılmasına bağlı

**Konum**  `workers/orders-hub/src/index.ts:1310–1314,1331–1360,1978–2008` • runKvkkAutoCleanup

**Kanıt ve etki**  Ham etiket saklanıyor. Temizlik rapor isteğinin bekleme görevinde başlıyor. Rapor alınmayan firmada bu mekanizma çalışmıyor. Hata yutuluyor ve başarısız deneme de 30 dakikalık aralığı başlatıyor.

**Düzeltme**  Firma bazlı zamanlanmış ve yeniden denenebilir temizlik ekle. Başarılı zamanı ve silinen sayıyı kişisel verisiz kaydet. Ham etiket için saklama ihtiyacını azalt, kalması gerekiyorsa mevcut anahtar yönetimiyle şifrele. Mevcut süreleri uzatma.

**Kalıcı test ve kabul**  Rapor açmadan 72 saati aşmış etiketi ve 30 günü geçmiş uygun iptal adını temizle. Yeni kayıt, diğer firma ve işlenmemiş iptal korunsun. İlk DB hatasından sonra yeniden dene.

**Komut**  `npm.cmd run test:security && npm.cmd run test:orders && npm.cmd run test:database`

### 16. Yüksek — Genel Bakış yetkisi sipariş yazma yollarına da geçiyor

**Konum**  `workers/api-gateway/src/index.ts:852–860,1598–1627`; `workers/orders-hub/src/index.ts:578–595,2072,2170,2523` • requireDepartment ve sipariş geçidi

**Kanıt ve etki**  Sipariş yolunda dört departmandan herhangi biri yeterli. Ek yönetici listesinde otomatik onay ayarı, baskı işareti ve toplama sıfırlama yok. Gösterge ekranı erişimi ile operasyon izni teknik olarak ayrılmıyor. Rol politikasını teyit et.

**Düzeltme**  Yöntem ve işlem bazında yetki tablosu uygula. Özet erişimini özetle sınırla. Otomatik onay ayarını açık yönetim iznine bağla. Yetkili depo ve sipariş operatörlerinin işlerini koru.

**Kalıcı test ve kabul**  Yalnız overview, yalnız channels, depo, sipariş operatörü ve yönetici için izinli ve yasak işlemleri ayrı sına. Reddedilen istekte alt servise çağrı ve kayıt değişikliği olmasın.

**Komut**  `npm.cmd run test:security && npm.cmd run test:orders && npm.cmd run test:database`

### 17. Yüksek — Tam doğrulama eski geçiş sayısında duruyor

**Konum**  scripts/test-variant-repair-integration.mjs:543 • A1; package.json • test:tsoft ve verify

**Kanıt ve etki**  11 SQL geçişi yükleniyor, A1 tam 10 bekliyor. Bu nedenle asıl group_key kontrollerine geçilmeden test durdu. Bellekte yalnız beklentiyi 11 yapınca 12/12 geçti. Dosya değiştirilmedi.

**Düzeltme**  Önce bu engeli kaldır. 10’u 11’e sabitlemek yerine gerekli geçişleri ve gerçek şema koşullarını doğrula. Tüm geçişler sıralı uygulanmalı. Eksik veya bozuk zorunlu şema hata vermeli.

**Kalıcı test ve kabul**  Mevcut 11 geçiş, ilave zararsız geçiş ve eksik zorunlu geçişi dene. İlk ikisi geçsin, sonuncu kalsın. group_key, boş renk, çift ayraç, önizleme ve uygulama testlerini tut.

**Komut**  `npm.cmd run test:integration && npm.cmd run test:tsoft && npm.cmd run test:database`

### 18. Orta — A5 kayıt başarısızlığı başarı olarak gösteriliyor

**Konum**  `apps/desktop/src/components/OrdersPage.tsx:621–657` • handleExecutePicklistPrint

**Kanıt ve etki**  Yazıcı başarılı olduktan sonra işaretleme yanıtı başarısız olsa bile yerel satırlar basıldı oluyor, önbelleğe yazılıyor ve olumlu bildirim çıkıyor. Kargo barkodu yeşil tik akışı ayrı.

**Düzeltme**  Yazıcıya gönderildi ve sunucuya kaydedildi durumlarını ayır. Hata halinde sadece kayıt işlemini yeniden denet, yeniden baskı yapma. Sunucu teyidi gelmeden kalıcı başarı gösterme.

**Kalıcı test ve kabul**  Yazıcı başarılı ve API 503 iken diğer kullanıcıda ve yerel kayıtta sahte başarı olmasın. Kayıt kurtarılınca iki oturum eşitlensin. İptalde sıfır çağrı.

**Komut**  `npm.cmd run test:orders`

### 19. Orta — Satış siparişlerinde tarih kapsamı ve toplam yanıltıcı

**Konum**  `apps/desktop/src/components/SalesOrdersPage.tsx:34–38,285`; `workers/orders-hub/src/adapters.ts:1028–1032,1323–1324,1517–1545`; `workers/orders-hub/src/index.ts:1391–1415,1460–1473` • all-orders

**Kanıt ve etki**  7/30/90/365 gün seçilebiliyor. Trendyol 14 günle sınırlı, HB 336 saat sabit, N11 sorgusuna seçilen gün gitmiyor. Ortak son tarih filtresi yok.

**Düzeltme**  Kanalın resmî zaman sınırına göre küçük aralıklar halinde çek. Ortak saat dilimi ve dönem filtresi uygula. Tam dönem alınamadığında kapsam ve eksiklik yaz. Özetleri aynı dönemden hesapla.

**Kalıcı test ve kabul**  7 gün seçiliyken 8 günlük kayıt dışarıda, 30 gün seçiliyken 20 günlük kayıt içeride olsun. Sınır zamanları ve dönemler arası mükerrer paketleri dene.

**Komut**  `npm.cmd run test:orders`

### 20. Orta — Geç dönen satış sorgusu güncel listeyi ezebiliyor

**Konum**  `apps/desktop/src/components/SalesOrdersPage.tsx:114–157,368–392` • SalesOrdersPage.loadOrders

**Kanıt ve etki**  Bayat önbellekle yenileme sürerken tarih değiştirilebiliyor. Sonuç ve finally blokları eski isteğin hâlâ geçerli olup olmadığını denetlemiyor.

**Düzeltme**  İstek sıra numarası, oturum ve sorgu anahtarıyla sonuç, hata ve yükleme durumunu koru. Önbellekten erken dönüş de eski isteği geçersiz kılsın.

**Kalıcı test ve kabul**  30 günlük yavaş istekten sonra hızlı 7 günlük sorgu gönder. İlk yanıt en son dönse de liste, sayaç ve hata 7 günlük sorguda kalsın. Çıkış sonrasında eski veri yazılmasın.

**Komut**  `npm.cmd run test:orders`

### 21. Orta — Barkod hatasında pencere kendiliğinden kapanıyor

**Konum**  `apps/desktop/src/components/OrdersPage.tsx:432–456,1224–1227` • handleOpenLabelModal

**Kanıt ve etki**  API hata verdiğinde veya paket uyuşmadığında setLabelModalTarget(null) çalışıyor. Kullanıcı sadece üst bantta açıklama görüyor.

**Düzeltme**  Pencereyi açık tut. Güvenli hata metni, aynı paket için tekrar dene ve kapat sun. Başarısızken baskı ve yeşil tik kapalı kalsın. Önceki etiket görünmesin.

**Kalıcı test ve kabul**  409, zaman aşımı, farklı paket ve sonradan gelen eski yanıtta pencere doğru siparişte kalsın. Geçerli yanıt gelmeden baskı köprüsüne çağrı yapılmasın.

**Komut**  `npm.cmd run test:orders && npm.cmd run test:labels`

### 22. Orta — A5 listesi 250 paket sınırını kullanıcıya bildirmiyor

**Konum**  `workers/orders-hub/src/index.ts:2388–2418`; `apps/desktop/src/components/OrdersPage.tsx:581–602` • /internal/picklist

**Kanıt ve etki**  251 uygun paketin yalnız ilk 250 tanesi hazırlamaya giriyor. Yanıtta kalan sayısı veya devam imleci yok. Özellikle tümünü yazdırmada aynı ilk grup tekrar seçilebilir.

**Düzeltme**  Kararlı sıralama ve paket anahtarına bağlı devam imleci kullan. Toplamı, bu grubu ve kalan sayıyı göster. Sadece başarılı grubu işaretle.

**Kalıcı test ve kabul**  249, 250 ve 251 paketle normal ve bayi akışlarını çalıştır. İki grupta 251 benzersiz paket elde et. İptal edilen grup basıldı sayılmasın.

**Komut**  `npm.cmd run test:orders`

### 23. Düşük — İptal satırlarının sağlayıcısı sabit T-Soft

**Konum**  `workers/orders-hub/src/index.ts:1220–1231` • cancelledListRows

**Kanıt ve etki**  Kanal kimliği okunuyor ancak channelProvider bütün iptallerde tsoft_rest atanıyor. N11 ve diğer kanalların sağlayıcı bilgisi yanlış taşınıyor.

**Düzeltme**  Güncel kanal kimliğinden sağlayıcıyı çöz. Silinmiş kanallar için kaydedilmiş sağlayıcı veya açık bilinmiyor durumu kullan. Tarihsel kanal etiketini koru.

**Kalıcı test ve kabul**  N11, Trendyol, HB, T-Soft ve silinmiş kanal iptallerinin kimlik, etiket ve sağlayıcısını doğrula. İptal ve paket sayaçları değişmesin.

**Komut**  `npm.cmd run test:orders`

## Sınırlar ve ek doğrulama

- Gerçek müşteri verisi, hesap sırrı, canlı ERP veya kargo sistemi, üretim D1 ve fiziksel yazıcı kullanılmadı. Testlerin geçmesi tüm üretim akışlarının sorunsuz olduğunu garanti etmez. Kod akışı bulguları, o hatanın üretimde gerçekleştiği anlamına gelmez.
- N11 için son koddaki 23–26 numaralı mevcut testler geçti. Gerçek etiketin hangi kimliği içerdiği ve son canlı DHL yanıtı bilinmiyor. 6 numara bağımsız bir karşı örnek. Gerçek gönderiyi yeniden oluşturarak deneme yapma. Maskelenmiş alan adları ve eşleşme sonuçlarıyla incele.
- Korgün mağazaya özel WSDL’si, HepsiJet hesaba özel sözleşmesi, T-Soft REST v1 durum kapsamı ve gerçek mağaza yetkileri ayrıca teyit edilmeli. İndirim aktivasyonunu mağaza panelinden canlı okumadım. KVKK başlığı teknik veri minimizasyonu incelemesidir. Hukuki uygunluk değerlendirmesi yapılmadı.
- İncelenen kaynaklarda Labelary veya taranan benzer dış barkod hizmetlerine aktif çağrı bulunmadı. Üretim ağı izlenmedi. Firma izolasyonu testlerinin geçmesi departman yetkileri ve oturum değişimindeki tüm ihtimalleri kapsamaz.
- Ek test borcu olarak çoklu mağaza için eşzamanlı hata kurtarma, uzun süreli kilit yenileme, eski DB’den güncelleme, dar ekran, oturum kapatılırken gecikmiş yanıt ve gerçek yazıcı kalibrasyonu ayrıca sınanmalı. Canlı veri kullanımı için ayrı onay gerekir.

## Resmî dayanaklar

- [N11 sipariş listeleme](https://developer.n11.com/documentation/n11-siparis-entegrasyonu/siparis-listeleme-servisi/) takip, kampanya ve sayfa alanlarını ayırıyor. [DHL/MNG Standard Query](https://apizone.mngkargo.com.tr/en/product/5498) referans ve gönderi numarasıyla farklı sorgular sunuyor. Bulgular 4–6, 8 ve 9.
- [Trendyol sipariş paketleri](https://developers.trendyol.com/reference/getshipmentpackages), [Hepsiburada sipariş entegrasyonu](https://developers.hepsiburada.com/tr/companies/hepsiburada?guide=siparis-entegrasyonu-onemli-bilgiler&product=siparis-olusturma-entegrasyonu&view=guide) ve [Amazon getOrders](https://developer-docs.amazon.com/sp-api/reference/getorders) ile sipariş kapsamı ve devam mantığı karşılaştırıldı. Amazon NextToken devamı özellikle kontrol edilmeli. Kodun 14 günlük sınırı uygulama davranışıdır. Bulgular 7–8 ve 19.
- [T-Soft ürünler](https://developer.tsoft.com.tr/api/urunler) ile variantCode, salePrice, salePriceDiscount ve showWithDiscount ayrımı incelendi. [Cloudflare D1 limitleri](https://developers.cloudflare.com/d1/platform/limits/) ve [zamanlanmış tetikleyiciler](https://developers.cloudflare.com/workers/configuration/cron-triggers/) toplu sorgu ve temizlik tasarımında dikkate alınmalı.
