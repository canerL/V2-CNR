# Proje Geliştirme Talimatları (Hızlı Başlangıç ve Yönlendirme)

Bu dosya hızlı başlangıç ve yönlendirme özetidir. Asıl ve kapsamlı anayasa kök dizindeki **`RULES.md`** (24 Temel Kural + 14 Bölüm) dosyasıdır; tüm geliştirmelerde eksiksiz uygulanır.

## 1. Kural Okuma ve Oturum Disiplini (`RULES.md` Bölüm 1)
- Yeni sohbet veya yeni çalışma oturumu başlangıcında `RULES.md` ve `AGENTS.md` dosyalarını oku.
- Aynı sohbette dosyalar değişmediyse ve kurallar bağlamda mevcutsa her mesajda tekrar baştan sona okuma; gerekirse değişiklik durumunu kontrol et.
- Dosyalar değiştiyse, sohbet bağlamı özetlendiyse/kaybolduysa veya güncellikten emin değilsen tekrar oku; ilgili bölümleri gerektiğinde yeniden incele.
- Tekrar okumamak kuralların uygulanmaması anlamına gelmez; önceden okunmuş tüm kurallar geçerlidir.

## 2. Güncel Dosya Esası, Dar Kapsam ve Çoklu Geliştirici Uyumu (`RULES.md` Bölüm 1)
- Her görevde bilgisayardaki güncel dosyaları esas al; eski sohbet hafızasını güncel sayma.
- Codex veya başka geliştiricilerin yaptığı düzenlemeleri, çalışan testleri ve commit edilmemiş git değişikliklerini geri alma/ezme; eşzamanlı değişiklikte yazmadan önce güncel içeriği kontrol et, gerçek çakışmada kullanıcıya bildir.
- Tüm projeyi sıfırdan tarama; görevi, ilgili dosyaları, bağımlılıkları ve risk seviyesini belirle. Gerekmedikçe `node_modules`, `dist`, `build`, `release`, `.git`, `.wrangler`, geçici dosyalar ve derleme çıktılarını tarama.

## 3. Zorunlu Çekirdek İlkeler (Referans Haritası)
- **Veritabanı (`RULES.md` Bölüm 2):** SQL öncesi `packages/core-db/migrations/` şemasını doğrula; tablo/sütun varsayma.
- **Resmi Doküman (`RULES.md` Bölüm 3):** Yalnızca etkilenen harici servisin güncel resmi dokümanını doğrula; görsel/CSS işlerinde gereksiz web araştırması yapma.
- **KVKK & Güvenlik (`RULES.md` Kurallar 20–24, Bölüm 7):** Sıfır firma izi, `WHERE tenant_id = ?`, AES-GCM anahtar koruması, yerel ZPL (harici barkod servisi yasağı), log/hata çıktısında hassas veri yasağı, testlerde gerçek müşteri verisi yasağı — hız için asla zayıflatılmaz.
- **Hata Düzeltme (`RULES.md` Bölüm 8):** Kök neden → yeniden oluştur → kalıcı regresyon testi → hatalı kodda fail doğrula → en küçük düzeltme → pass doğrula → risk bazlı kontroller.

## 4. Risk Bazlı Test ve Komut Özeti (`RULES.md` Bölüm 10 & 14)
- **A. Çok Düşük Risk (Doküman/Metin):** Dosya doğruluğu ve içerik bütünlüğü; gereksiz `typecheck`/test/build çalıştırma.
- **B. Düşük Risk (Görsel/CSS):** İlgili ekran/bileşen, responsive kontrol, gerekirse paket `typecheck`.
- **C. Orta Risk (Arama/Filtre/Form/Önbellek):** İlgili modül testi + paket `typecheck` + regresyon (yanlış müşteri/sipariş/paket/barkod/firma verisi riski varsa **Yüksek Risk**).
- **D. Yüksek Risk (ERP, T-Soft, Korgün, stok/fiyat/KDV, sipariş/kargo/barkod, DB/migration, `shared-contracts`, KVKK/yetki/güvenlik):** İlgili modül + regresyon + `test:database` + `test:integration` + `test:security` + güncel doküman + `typecheck` (geniş etkide `npm.cmd run verify`).
- **E. Release / Deploy Öncesi:** `npm.cmd run verify` (`test:all` + `typecheck` + `build:desktop`). Kullanıcı açıkça istemeden canlı DB'ye dokunma, deploy, `git push`, commit veya sürüm değişikliği yapma.
- **Tekrarı Önle (`RULES.md` Bölüm 14-F):** `test:all` / `verify` içinde çalışan testleri ayrıca tekrarlama; son kod değişikliğinden sonra güncel kod üzerinde doğrula; bağımsız testleri güvenli ise paralel çalıştır.

## 5. Raporlama ve Bağlantı Kesintisi (`RULES.md` Bölüm 12 & 14-F)
- Küçük işlerde kısa, kritik işlerde eksiksiz ama öz rapor ver; test edilmemiş alanı başarılı gösterme, doğrulanan/doğrulanamayanı ayır.
- Bilgisayar/dosya bağlantısı kesilirse gecikmeden bildir; erişilemeyen dosyayı değiştirilmiş gösterme; bağlantı gelince güncel dosyaları kontrol edip kaldığın yerden devam et.
