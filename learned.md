# Learned Playbook — Full-Stack Web + CLI (`npx`) + Electron Desktop + CI/CD Rehberi

Bu doküman, `storytel-client` geliştirilirken ve yayınlanırken baştan sona öğrenilen mimari kararları, karşılaşılan gerçek hataları (bug/pitfall) ve çalışan çözümleri bir sonraki projelerde doğrudan başucu rehberi olarak kullanmak üzere özetler.

---

## 1. Mimari Desen: Tek Kod Tabanından 4 Dağıtım Kanalı

Aynı Next.js projesini kod tekrarı yapmadan 4 farklı kanaldan dağıtmak mümkündür:

1. **Yerel Web & PWA:** `npm run dev` / `npm start` ile tarayıcıda çalışan uygulama.
2. **Sıfır Kurulum CLI (`npx <paket-adı>`):** npm üzerinden tek komutla indirilen, yerel sunucuyu ayağa kaldırıp varsayılan tarayıcıyı açan paket.
3. **Cross-Platform Masaüstü Uygulaması (Electron):** Windows (`.exe` Setup & Portable), macOS (`.dmg` & `.zip` — `arm64` + `x64`) ve Linux (`.deb` & `.AppImage`).
4. **Tanıtım & İndirme Sitesi (GitHub Pages):** Repo içindeki statik `docs/` klasöründen otomatik yayınlanan landing page.

---

## 2. Next.js `standalone` Paketleme İncelikleri

Next.js uygulamasını hem npm paketine hem de Electron içine gömmek için `next.config.ts` içinde `output: "standalone"` kullanılır:

```ts
const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname),
  outputFileTracingExcludes: {
    "*": [".data/**", "dist-electron/**", "docs/**"], // Kullanıcı verisi ve build çıktıları pakete sızmasın!
  },
  images: {
    unoptimized: true, // Yerel/masaüstü paketlerde sharp bağımlılığı sorunlarını önler
  },
};
```

### Kritik Tuzak: `public/` ve `.next/static/` Kopyalanmaz!
`next build` komutu `.next/standalone/server.js` üretir ancak **`public/` ve `.next/static/` klasörlerini standalone içine kopyalamaz**. Build sonrasında küçük bir script (`scripts/copy-standalone-assets.js`) ile:
- `public/` → `.next/standalone/public/`
- `.next/static/` → `.next/standalone/.next/static/`
kopyalanmalı ve varsa yerel testlerden kalan `.next/standalone/.data` dizini mutlaka silinmelidir.

---

## 3. npm & `npx` CLI Paketi Yayınlama

### `.gitignore` vs `.npmignore` Tuzağı
- `.gitignore` içinde `.next/` bulunduğu için, eğer projede **`.npmignore` dosyası yoksa** npm varsayılan olarak `.gitignore` kurallarını kullanır ve `.next/standalone` klasörünü pakete **dahil etmez** (`npx` çalıştığında `Standalone build not found` hatası verir!).
- Çözüm:
  1. `.npmignore` oluşturup `.next/` satırını oraya **koymamak** (sadece `src/`, `tests/`, `dist-electron/`, `.data/` gibi gereksiz kaynakları hariç tutmak).
  2. `package.json` içinde açıkça `"files"` dizisi tanımlamak:
     ```json
     "bin": { "my-app": "./bin/cli.js" },
     "files": [
       "bin/**/*",
       "scripts/**/*",
       ".next/standalone/**/*",
       "!.next/standalone/.data/**/*",
       "public/**/*"
     ],
     "scripts": {
       "build": "next build && node scripts/copy-standalone-assets.js",
       "prepublishOnly": "npm run build"
     }
     ```
- `bin/cli.js` dosyasının ilk satırı mutlaka `#!/usr/bin/env node` olmalıdır.
- Çapraz platform tarayıcı açarken harici pakete gerek yoktur:
  - Windows: `spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref()`
  - macOS: `spawn("open", [url], { detached: true, stdio: "ignore" }).unref()`
  - Linux: `spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref()`

---

## 4. Electron Masaüstü Sarmalayıcı & Güvenlik

### Neden `extraResources` Kullanılmalı?
Electron uygulamaları `asar: true` ile arşivlenir, ancak Next.js standalone sunucusu dinamik dosya sistemi okumaları yaptığı için `.next/standalone` klasörü `asar` dışına (`extraResources`) kopyalanmalıdır:

```json
"files": ["electron/**/*", "public/icon.png"],
"extraResources": [
  { "from": ".next/standalone", "to": "standalone", "filter": ["**/*"] }
],
"asar": true
```

Böylece Electron içinde sunucu yolu `path.join(process.resourcesPath, "standalone", "server.js")` üzerinden doğrudan `require(serverPath)` ile **in-process** (ayrı bir Node binary'sine ihtiyaç duymadan!) çalıştırılabilir.

### Dinamik Port Yedeklemesi (Port Fallback)
Sabit bir port (örn. `38421`) başka bir süreç tarafından tutuluyorsa uygulama açılmaz; her açılışta tamamen rastgele port (`0`) kullanılırsa da `http://127.0.0.1:<port>` origin'i değiştiği için `localStorage` sıfırlanır.
- **En iyi yöntem:** Önce sabit portu (`38421`) `net.createServer()` ile test et; boşsa onu kullan (`localStorage` korunsun), doluysa `listen(0, "127.0.0.1")` ile otomatik boş porta düş.

### Şifreleme Anahtarını OS Keychain (`safeStorage`) ile Korumak
- Oturum/token verilerini diskte düz JSON yerine **AES-256-GCM** ile şifrele.
- Master key'i düz dosya olarak bırakmak yerine Electron `safeStorage` (macOS Keychain, Windows DPAPI, Linux Secret Service) ile şifrelenmiş `.master.key.safe` olarak sakla ve çalışma anında `process.env` üzerinden sunucuya aktar.
- Eski sürümden kalan düz `.master.key` varsa ilk açılışta `safeStorage`'a migrate et, şifre çözmeyi doğruladıktan sonra düz dosyayı sil; CLI (`npx`) modunda ise `0600` izinli dosya fallback olarak çalışmaya devam etsin.

### Pencere Güvenliği
`BrowserWindow` oluştururken her zaman şu üçlü aktif olmalıdır:
```js
webPreferences: {
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  preload: path.join(__dirname, "preload.js"),
}
```
Ve dış linkler Electron içinde açılmak yerine `setWindowOpenHandler` ile sistem tarayıcısına (`shell.openExternal`) yönlendirilmelidir.

---

## 5. macOS Kod İmzalama, Gatekeeper & Notarization (Tüm Tuzaklar)

### 5.1. *"App is damaged and can't be opened"* Hatasının Gerçek Sebebi
Tarayıcıdan (Chrome/Safari) indirilen imzasız veya notarize edilmemiş `.dmg` dosyalarına macOS `com.apple.quarantine` extended attribute ekler. Özellikle Apple Silicon (`arm64`) Mac'lerde Gatekeeper bunu yanıltıcı şekilde **"bozuk (damaged), çöpe taşıyın"** diyerek engeller.
- **Kullanıcı için anlık çözüm:** `xattr -cr "/Applications/App Name.app"`
- **Kalıcı çözüm:** Apple `Developer ID Application` sertifikası ile imzalama + Apple Notarization.

### 5.2. iOS Developer Hesabıyla macOS İmzalama Yapılır mı?
**Evet.** Yıllık 99\$'lık **Apple Developer Program** üyeliği hem iOS hem macOS dağıtımını kapsar (yalnızca sertifikayı üretmek için **Account Holder** yetkisi gerekir ve `iOS Distribution` değil **`Developer ID Application`** sertifikası seçilmelidir).

### 5.3. Keychain Access Açmadan Terminal + Tarayıcı ile `.p12` Üretme
1. Private key + CSR oluştur:
   ```bash
   openssl genrsa -out mac_dev_id.key 2048
   openssl req -new -key mac_dev_id.key -out mac_dev_id.csr -subj "/CN=Ad Soyad/C=TR"
   ```
2. `developer.apple.com/account/resources/certificates/add` → **Developer ID Application** seç → `mac_dev_id.csr` yükle → `developerID_application.cer` indir.
3. **OpenSSL 3.x / 4.x `.p12` Tuzağı:** Homebrew ile kurulu modern OpenSSL (`3.x` / `4.x`) varsayılan olarak yeni PBES2 şifrelemesi kullanır ve macOS `security import` bunu reddedebilir! Bu yüzden dönüşümde ya macOS'un yerleşik `/usr/bin/openssl` (LibreSSL) aracı kullanılmalı ya da `-legacy` bayrağı verilmelidir:
   ```bash
   /usr/bin/openssl x509 -inform DER -in developerID_application.cer -out developerID_application.pem
   /usr/bin/openssl pkcs12 -export -out mac_dev_id.p12 -inkey mac_dev_id.key -in developerID_application.pem -passout "pass:$P12_PASS"
   base64 -i mac_dev_id.p12 | pbcopy
   ```

### 5.4. Hardened Runtime & Entitlements (`electron/entitlements.mac.plist`)
Notarization için `hardenedRuntime: true` zorunludur; Electron V8 JIT motorunun çökmemesi için şu 4 entitlement şarttır:
- `com.apple.security.cs.allow-jit`
- `com.apple.security.cs.allow-unsigned-executable-memory`
- `com.apple.security.cs.allow-dyld-environment-variables`
- `com.apple.security.cs.disable-library-validation`

### 5.5. `electron-builder` v25 `SecKeychainUnlock` Bug'ı ve Kesin Çözümü
**Karşılaşılan Hata:** GitHub Actions `macos-latest` üzerinde `CSC_LINK` ve `CSC_KEY_PASSWORD` doğrudan `electron-builder` v25.1.8'e verildiğinde şu hatayla patlar:
```text
Exit code: 1. Command failed: /usr/bin/security set-key-partition-list -S apple-tool:,apple: -s -k *** ...keychain
security: SecKeychainUnlock: The user name or passphrase you entered is not correct.
```
**Kök Neden:**
1. `electron-builder` v25 (`macCodeSign.js`), geçici keychain'i rastgele bir `keychainPassword` ile oluşturur, ancak `security set-key-partition-list -k` komutuna yanlışlıkla keychain parolasını değil `.p12` parolasını (`CSC_KEY_PASSWORD`) gönderir!
2. Ayrıca yeni sertifikalar **Apple Developer ID G2** alt otoritesinden üretildiği için runner'da `DeveloperIDG2CA.cer` ara sertifikası yüklü değilse veya keychain `security list-keychains -d user` listesinde değilse `0 valid identities found` döner.

**Çalışan GitHub Actions Çözümü (`CSC_LINK` yerine `CSC_KEYCHAIN` kullanmak):**
`CSC_LINK` değişkenini `electron-builder`'dan gizleyip (`MAC_CERT_P12` adıyla alıp) keychain'i kendimiz kurup `CSC_KEYCHAIN` olarak veririz:

```yaml
      - name: Build macOS Packages (.dmg & .zip)
        if: runner.os == 'macOS'
        env:
          MAC_CERT_P12: ${{ secrets.CSC_LINK }}
          MAC_CERT_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}
          APPLE_ID: ${{ secrets.APPLE_ID }}
          APPLE_APP_SPECIFIC_PASSWORD: ${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}
          APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
        run: |
          if [ -n "$MAC_CERT_P12" ] && [ -n "$MAC_CERT_PASSWORD" ]; then
            KEYCHAIN_PATH="$RUNNER_TEMP/app-signing.keychain-db"
            KEYCHAIN_PASS="$(openssl rand -hex 16)"
            CERT_PATH="$RUNNER_TEMP/dev-id.p12"
            G2_CA_PATH="$RUNNER_TEMP/DeveloperIDG2CA.cer"

            echo "$MAC_CERT_P12" | base64 --decode > "$CERT_PATH"
            curl -fsSL https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer -o "$G2_CA_PATH"

            security create-keychain -p "$KEYCHAIN_PASS" "$KEYCHAIN_PATH"
            security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
            security unlock-keychain -p "$KEYCHAIN_PASS" "$KEYCHAIN_PATH"

            EXISTING_KCS=$(security list-keychains -d user | tr -d '"' | tr '\n' ' ')
            security list-keychains -d user -s "$KEYCHAIN_PATH" $EXISTING_KCS

            security import "$G2_CA_PATH" -k "$KEYCHAIN_PATH" -T /usr/bin/codesign -T /usr/bin/productbuild
            security import "$CERT_PATH" -k "$KEYCHAIN_PATH" -P "$MAC_CERT_PASSWORD" -T /usr/bin/codesign -T /usr/bin/productbuild
            security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASS" "$KEYCHAIN_PATH" >/dev/null

            security find-identity -v -p codesigning "$KEYCHAIN_PATH"
            export CSC_KEYCHAIN="$KEYCHAIN_PATH"
          fi

          npx electron-builder --mac dmg zip --publish never
```

### 5.6. Gerekli 5 GitHub Actions Secret'ı
- `CSC_LINK`: Base64 kodlanmış `.p12` sertifikası
- `CSC_KEY_PASSWORD`: `.p12` dışa aktarma parolası
- `APPLE_ID`: Apple Developer e-posta adresi
- `APPLE_TEAM_ID`: 10 haneli Apple Developer Team ID
- `APPLE_APP_SPECIFIC_PASSWORD`: `account.apple.com` → *Giriş Yapma ve Güvenlik → Uygulamaya Özgü Parolalar* bölümünden üretilen parola

### 5.7. Hem Apple Silicon (`arm64`) Hem Intel (`x64`) Desteği
`macos-latest` runner varsayılan olarak sadece kendi mimarisini (`arm64`) üretir; `package.json` içinde `arch: ["arm64", "x64"]` yazsa bile CLI komutuna `--arm64 --x64` eklenmezse `electron-builder` yalnızca `arm64` çıkarır (`--mac dmg zip --arm64 --x64` verilmelidir; `x64` paketi `dist-electron/mac/`, `arm64` paketi `dist-electron/mac-arm64/` altına çıkar).
Ayrıca `DEBUG=electron-notarize:notarytool` eklendiğinde (parolalar otomatik maskelenir) Apple Notarization ilerlemesi canlı takip edilebilir. İlk sertifikayla yapılan ilk Apple Notarization talebi 30–45+ dakika sürebilir; sonrakiler hızlanır.

---

## 6. Windows Kod İmzalama & SmartScreen Gerçekleri

- **Self-signed sertifika işe yaramaz:** Windows SmartScreen yalnızca yetkili CA'lardan (DigiCert, Sectigo, Certum, SSL.com, Azure Trusted Signing) alınan sertifikaları tanır.
- **SignPath Foundation (Ücretsiz OSS İmzalama):** Yeni açılmış projeleri hemen onaylamaz; GitHub star/fork sayısı, dış makaleler, Reddit/YouTube/topluluk tartışmaları gibi görünürlük sinyalleri oluştuktan sonra başvurmak gerekir.
- **Pratik Çözüm:** Topluluk büyümesi sağlanana kadar `README` ve otomatik GitHub Release gövdesine (`softprops/action-gh-release@v2` `body:` alanı) *"More info (Ek bilgi) → Run anyway (Yine de çalıştır)"* notu eklemek standart yaklaşımdır.

---

## 7. GitHub Actions Release & GitHub Pages İpuçları

### 7.1. Tag Push Tuzağı (GitHub Desktop)
- **GitHub Desktop** üzerinden normal *Push origin* butonuna basıldığında yalnızca branch (`main`) gider, **yerel git tag'leri (`v1.1.5`) pushlanmaz**!
- `on: push: tags: ["v*"]` tetikleyicisinin çalışması için ya terminalden `git push origin main --tags` çalıştırılmalı ya da workflow içine `workflow_dispatch` (`inputs.tag_name`) eklenerek Actions sekmesinden tek tıkla tetiklenebilir olmalıdır.

### 7.2. Çoklu İşletim Sistemi Release Pipeline Yapısı
1. `build-desktop` job'u `matrix.os: [windows-latest, ubuntu-latest, macos-latest]` üzerinde paralel çalışır (`--publish never` ile sadece paket üretir).
2. Her işletim sistemi `dist-electron/*.*` çıktılarını `actions/upload-artifact@v4` ile yükler.
3. Tek bir `publish-github-release` job'u (`needs: build-desktop`) tüm artifact'ları `merge-multiple: true` ile indirip `softprops/action-gh-release@v2` ile tek seferde temiz bir GitHub Release oluşturur ve ardından `NPM_TOKEN` tanımlıysa `npm publish` çalıştırır.

### 7.3. GitHub Pages Dağıtımı (`deploy-pages.yml`)
Statik bir tanıtım sayfası için ayrı branch (`gh-pages`) tutmaya gerek yoktur:
- Repo içindeki `docs/` klasörünü `actions/upload-pages-artifact@v3` + `actions/deploy-pages@v4` ile doğrudan yayınla.
- Workflow'da şu izinler unutulmamalıdır:
  ```yaml
  permissions:
    contents: read
    pages: write
    id-token: write
  ```
- GitHub Repo **Settings → Pages → Build and deployment → Source** ayarı **GitHub Actions** olarak seçilmelidir.

---

## 8. Uygulama İçi Güvenlik & Arayüz (UX) Dersleri

1. **HTML İçeriklerde Kara Liste Değil İzin Listesi (Allowlist) Kullan:**
   Kullanıcının yüklediği EPUB/HTML dosyalarını `dangerouslySetInnerHTML` ile basarken `<script>` silen basit regex'ler `<svg onload=...>`, `<img src="data:image/svg+xml..." />`, tırnak içi `>` (`onerror="1>2;alert(1)"`) veya HTML entity (`jav&#x09;ascript:`) ile aşılır. Her zaman yalnızca izin verilen etiket ve attribute'ları baştan inşa eden **quote-aware allowlist sanitizer** kullan.
2. **Single-Flight Token Yenileme:**
   Aynı anda 5 API isteği 401/token-expired aldığında 5 ayrı refresh isteği atıp yarış durumu (race condition) yaratmamak için uçuş halindeki promise'i `Map<string, Promise<string>>` (`inFlight`) içinde paylaş.
3. **Sık Güncellenen Media State'lerinde `React.memo`:**
   Ses oynatıcı her saniye `currentTime` güncellediğinde metin okuyucu yeniden render olup `innerHTML` tazelerse kullanıcının fareyle seçtiği metin (text selection) kaybolur. Metin gövdesini `React.memo` ile izole et.
4. **Araç Çubuklarında Yatay Scroll Yerine `...` Overflow Menüsü:**
   Üst barda 8-10 butonu `overflow-x-auto` ile dizmek dar ekranlarda kötü bir deneyim yaratır. En sık kullanılan 2-3 aksiyonu görünür bırakıp görünüm/dosya ayarlarını `Escape` ve dış-tıklama destekli bir `...` popover menüsüne topla. **Dikkat:** Menü içinden tetiklenen `<input type="file" ref={fileInputRef} className="hidden" />` elemanını koşullu `{showMoreMenu && (...)}` bloğunun **dışında** tut; aksi halde menü kapandığı anda input DOM'dan silinir ve dosya seçimi çalışmaz!

---

## 9. Yeni Proje Başlangıç Kontrol Listesi (Checklist)

- [ ] `next.config.ts` → `output: "standalone"`, `outputFileTracingExcludes`, `images.unoptimized: true`
- [ ] `scripts/copy-standalone-assets.js` → `public/` ve `.next/static/` kopyalama + `.data/` temizliği
- [ ] `.npmignore` + `package.json` `files` & `bin` kontrolü (`npm pack --dry-run` ile içerik testi!)
- [ ] `electron/main.js` → `contextIsolation: true`, `sandbox: true`, dinamik port fallback, `safeStorage` master key
- [ ] `electron/entitlements.mac.plist` + `package.json` `hardenedRuntime: true` & `arch: ["arm64", "x64"]`
- [ ] GitHub Secrets → `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `NPM_TOKEN`
- [ ] `.github/workflows/release.yml` → `CSC_KEYCHAIN` + `DeveloperIDG2CA.cer` kurulumu ve `workflow_dispatch` desteği
- [ ] `README` & Release gövdesi → Windows SmartScreen bilgilendirme notu
- [ ] `.github/workflows/deploy-pages.yml` → `docs/` klasöründen otomatik GitHub Pages yayını

---

## Storytel API Rate Limit (`HTTP 429`) Bulguları (2026-12-01 / 2026-12-02)

### Gözlemlenen Olay
- **Tetikleyen İşlem**: Toplu indirmede ~140+ kitap (`158` öğe: MP3 + EPUB) arka arkaya hız sınırlaması (pacing) olmadan `https://api.storytel.net/assets/v2/consumables/{id}/abook` ucuna gönderildi.
- **Limiti Yeme Süresi**: İlk seri isteklerden **~4–5 dakika** içinde (`22:21` → `22:25`) Storytel API gateway hız sınırına takıldı.
- **Dönen Ham Yanıt**:
  - `HTTP 429`
  - `Retry-After`: `null` (süre başlığı döndürülmüyor)
  - Body: `{"message":"rate limit exceeded"}`
- **Soğuma (Cooldown) Süresi**: `22:25` itibarıyla başlayan limit `22:32`, `23:01` ve `00:08` kontrollerinde de devam etti (**1.5+ saat**; pratikte uzun pencere / saatlik veya günlük kota).
- **Etkilenmeyen Uçlar**: `/libraries/bookshelf`, `/book-details/...`, `/search/v2`, `/bookmarks/position` normal (`200 OK`) çalışmaya devam ediyor; yalnızca `assets/v2/consumables/*/abook` (ve oynatma akışı) kilitleniyor.

### Uygulanan Koruma Kuralları (`src/lib/downloads.ts` & `BulkDownloadModal.tsx`)
1. **Atomik Slot Rezervasyonu + Rastgele Jitter (`8 sn + 0..2 sn`)**: `resolveItemDownloadUrl` her işçiye sırayla zaman dilimi rezerve eder; `2x–4x` paralellikte bile işçiler aynı anda Storytel'e istek atamaz (dakikada en fazla ~6–7 istek).
2. **Her 20 İstekten Sonra 2 Dakika Otomatik Mola (`BATCH_BREATHER`)**: Saatlik/kayan pencere anti-scraping kotasına takılmamak için her 20 URL çözümlemesinden sonra otomatik 120 sn dinlenme uygulanır.
3. **İmzalı CDN URL Önbelleği (`20 dk TTL`)**: Duraklatıp devam ettirilen (`Range` resume) indirmelerde Storytel `assets/v2/consumables/*` ucu tekrar çağrılmaz; mevcut CDN bağlantısı kullanılır (CDN `401/403` dönerse otomatik yenilenir).
4. **Varsayılan Paralellik**: Toplu indirme varsayılanı **`1x`** (Önerilen) olarak ayarlandı.
5. **429 Anında Akıllı Duraklatma (`pauseOtherQueueItems`)**: `HTTP 429` alındığında ilgili öğe net hata mesajıyla `error` durumuna geçerken kuyruktaki diğer tüm öğeler `paused` durumuna alınır; Storytel'e ek istek gönderilmez.
6. **Sadece Eksikler Kuyruklanır**: `listAllDriveUploadedFiles` + lokal disk kontrolü ile zaten mevcut olan kitaplar Storytel API'ye hiç sorulmaz.
7. **Detay/Önizleme Ekranlarında Gizli Stream Probe Kaldırıldı (`GET /api/books/[id]`)**: Önceden her kitap detayı ve Keşfet önizlemesi yalnızca dosya boyutu (`~MB`) hesaplamak için arka planda `getAudioStreamUrl` + `getEbookDownloadUrl` çağırıp Storytel `429` kotasını gizlice tüketiyordu. Artık varsayılan olarak süre bazlı tahmin kullanılır; `assets/v2/consumables/*` yalnızca gerçek dinleme ve indirme başlatıldığında çağrılır.
