# Learned Playbook — Full-Stack Web + CLI (`npx`) + Electron Desktop + Android TV + CI/CD Rehberi

Bu doküman, `storytel-client` geliştirilirken, Android TV APK'sı çıkarılırken ve yayınlanırken baştan sona öğrenilen mimari kararları, gerçek TV donanımında karşılaşılan hataları (bug/pitfall) ve çalışan çözümleri bir sonraki projelerde doğrudan başucu rehberi olarak kullanmak üzere özetler.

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
- [ ] `android/app/build.gradle.kts` → `_next/` asset'lerinin silinmemesi için `ignoreAssetsPattern` ayarı
- [ ] `AndroidManifest.xml` → `android:largeHeap="true"`, `leanback` (`required="false"`), `touchscreen` (`required="false"`)
- [ ] `TvNavigationSupport` + `TvMouseController` → Tüm kartlarda odak (`button`/`tabIndex`), TV'de ok-tuşu çakışma koruması, çift OK Fare Modu

---

## 10. Android TV APK Dönüşümü (Next.js Static Export + Kotlin Local Server + WebView)

Aynı Next.js/React uygulamasını UI'ı sıfırdan yazmadan tam bağımsız Android TV APK'sına dönüştürürken uygulanan mimari ve gerçek cihaz (`Arcelik_2K_Google_TV`, `Android 14 Emulator`) testlerinde yakalanan kritik dersler:

### 10.1 Mimari: Next.js Static Export + Native Kotlin Local HTTP Server
APK içine Node.js gömmek (~60-100 MB şişkinlik) yerine:
1. **Build Köprüsü (`scripts/build-android-tv.js`):** Next.js `output: "export"` statik çıktıda `src/app/api` klasörünü desteklemez. Build script'i build öncesinde `src/app/api` klasörünü geçici olarak proje dışına taşır, `NEXT_OUTPUT=export npx next build` çalıştırır, çıktıyı `android/app/src/main/assets/web/` altına kopyalar ve `finally` bloğunda `src/app/api`'yi mutlaka geri koyar.
2. **Yerel Köprü Sunucu (`LocalApiServer.kt`):** APK açılışında `127.0.0.1:38421` (meşgulse `ServerSocket(0)`) üzerinde hafif bir HTTP sunucusu ayağa kalkar; hem `assets/web` dosyalarını servis eder hem de uygulamanın beklediği tüm `/api/*` uçlarını (`LocalStore.kt` AES-256-GCM + Android Keystore ile) native Kotlin'de karşılar.
3. **Sıfır React Çatallanması:** React bileşenleri masaüstü/web ile birebir aynı `/api/...` fetch sözleşmesini kullanır.

### 10.2 `aapt2` Asset Tuzağı (`_next/` Klasörü APK'ya Girmez!)
Android Gradle paketleyicisi `aapt2`, varsayılan olarak `_` (alt tire) ile başlayan klasör ve dosyaları (`_next/`) APK'dan gizlice dışlar! Sonuçta `index.html` yüklenir ama tüm JS/CSS chunk'ları `404` alıp siyah ekran oluşur.
- **Çözüm:** `android/app/build.gradle.kts` içine `!*.*` (gizli/alt-tire kuralı) hariç tutacak şekilde `ignoreAssetsPattern` ekle:
  ```kotlin
  androidResources {
      ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:!CVS:!thumbs.db:!picasa.ini:!*.orig:!~*"
  }
  ```
- Ayrıca static server'da uzantılı dosya veya `_next/` istekleri bulunamazsa `index.html`'e fallback yapma; sıkı `404` dön ki eksik asset hemen fark edilsin.

### 10.3 Next.js Static Export & SSR Hydration Tuzakları
`window.storytelAndroidTv` köprüsü Android WebView'da `onPageFinished` ile sonradan enjekte edildiği için render sırasında doğrudan `Boolean(window.storytelAndroidTv?.isAndroidTv)` okumak hydration uyuşmazlığına (veya ilk karede kayıp UI'a) yol açabilir.
- **Çözüm:**
  - `const [isAndroidTv, setIsAndroidTv] = useState(false);` başlatıp `useEffect` içinde güncelle.
  - TV'de gizlenecek küçük UI elemanlarında (ör. PiP butonu) hydration riski olmadan `.tv-mode [data-hide-on-tv="true"] { display: none !important; }` CSS kuralını kullan.

### 10.4 WebView OAuth / SSO Çerez & `evaluateJavascript` Tuzakları
Masaüstü Playwright SSO akışını Android WebView (`SsoLoginActivity.kt`) içine taşırken 3 kritik fark çıktı:
1. **`evaluateJavascript` JS `Promise` Beklemez:** `(async () => { ... })()` doğrudan çağrılırsa callback'e `{}` döner! Çözüm: `webView.addJavascriptInterface(SsoCaptureBridge(), "__bridge")` bağlayıp `async` fonksiyonun sonunda `window.__bridge.onCapture(JSON.stringify(...))` çağır.
2. **Çerez Adı ve Subdomain:** `storytel_session` (alt tireli!) ve `storytel.session` ihtimallerini `www.storytel.com`, `storytel.com`, `api.storytel.com` üzerinde `CookieManager.flush()` sonrası kontrol et. Firebase API anahtarını yalnızca `value.apiKey` değil `entry.fbase_key` (`firebase:authUser:<apiKey>:[DEFAULT]`) ve `localStorage` fallback'inden de oku; kullanıcı başka subdomain'de kaldıysa `www.storytel.com`'a yönlendirip IndexedDB'yi oku.
3. **Senkron Durum Başlatma:** Native `startSsoLogin()` çağrıldığı anda React polling ilk `800ms` içinde `"idle"` okuyup iptal etmesin diye `apiServer.ssoState = "waiting_login"` değerini `uiHandler.post` öncesinde senkron set et.

### 10.5 TV QR Kod & Yerel Wi-Fi Oturum Aktarımı (Güvenli Tasarım)
Kumandayla giriş veya WebView Google engeli senaryoları için:
- **Ana Sunucuyu Dışa Açma:** Ana `LocalApiServer` daima `127.0.0.1`'de kalsın. Yalnızca kullanıcı "QR ile Giriş" başlattığında geçici bir `ServerSocket(0, 20, InetAddress.getByName("0.0.0.0"))` aç, CSPRNG token (`?t=...`, `MessageDigest.isEqual`) + 10 dakika TTL koy, işlem bitince/iptalde soketi hemen kapat.
- **Harici Bağımlılıksız QR:** Küçük saf Kotlin `QrCode.kt` (Version 1–6 Byte-mode SVG) üretip React tarafında `<img src={"data:image/svg+xml;utf8," + encodeURIComponent(qrSvg)} />` ile bas (`dangerouslySetInnerHTML` kullanma).
- **SSRF Koruması:** PC/Web uygulamasından TV'ye oturum gönderen backend endpoint'i (`/api/auth/tv-pair/push`) yalnızca `http:` protokolüne ve özel yerel IPv4 aralıklarına (`127.0.0.1`, `10.*`, `192.168.*`, `172.16-31.*`) izin vermelidir.

### 10.6 TV Kumanda (D-Pad) & Sanal Fare Modu (`TvMouseController`)
1. **`<div onClick>` Odak Ölü Noktasıdır:** TV D-Pad yalnızca `<button>`, `<a>`, `<input>`, `<select>` veya `tabIndex={0}` elemanlara geçer. Tüm profil/kitap/kelime kartlarını `<button type="button">` yap; içinde ikinci bir buton varsa iç içe `<button>` koymak yerine dış karta `role="button" tabIndex={0}` + `Enter/Space` `onKeyDown` ver. Modal açıldığında ana karta `autoFocus` koy.
2. **Klavye Kısayolu Çakışması:** Masaüstü medya kısayolları (`ArrowLeft`/`ArrowRight` ile `±15sn` sarma) TV'de kumanda yön tuşlarına her basışta sesi ileri/geri sarar! Masaüstü klavye dinleyicisini `if (isTv || e.defaultPrevented) return;` ile devreden çıkar; TV kumandadaki fiziksel medya tuşlarını (`KEYCODE_MEDIA_*`) native `MediaSession` + `dispatchKeyEvent` ile ayrı yönet.
3. **Katmanlı Geri Tuşu (`KEYCODE_BACK`):** İç içe modal/panel/okuyucu açıkken en üstteki katmanı kapatmak için `document.querySelector('[data-tv-close="true"]')` (ilkini alır!) yerine `Array.from(document.querySelectorAll('[data-tv-close="true"]')).filter(isVisible).pop()` (son/en üst görünür olanı) kullan.
4. **Sanal Fare Modu (`TvMouseController.kt`):** Web sitelerinde veya odaklanamayan UI öğelerinde özgür gezinme için:
   - Tek OK tıklamasını `230ms` bekletip çift OK geldiğinde tek tıklamayı iptal ederek (`pendingSingleOkRunnable`) kazara tıklama olmadan Fare Modu'nu aç/kapat (ayrıca `460ms` basılı OK ve `Menu` tuşu da anında açar; `BACK` önce Fare Modu'nu kapatır).
   - `16ms` (60fps) ivmeli imleç hareketi + tek OK'ta `MotionEvent.ACTION_DOWN/UP` + ekran üst/alt kenarında ve Channel/Page tuşlarında `ACTION_SCROLL` (`AXIS_VSCROLL`) gönder; üst bilgilendirme rozetini 3 saniye sonra gizle ki arama kutusunu kapatmasın.

### 10.7 Gerçek TV Donanımı: `128 MB` Heap, Regex & `720p` Viewport Tuzakları
1. **EPUB/MP3 İndirmede `OutOfMemoryError` (`128 MB` TV Heap Sınırı):**
   - Büyük dosyaları `ByteArrayOutputStream.readBytes()` ile RAM'de büyütmek `16-32 MB` ardışık blok ararken uygulamayı çökertir!
   - **Çözüm:** `downloadToFile()` ile `16 KB` tampon kullanarak doğrudan diske stream et, `ZipFile(file)` üzerinden **yalnızca `.opf`/`.xml`/`.html`/`.xhtml` dosyalarını** oku (gömülü resim/fontları hiç açma), ayrıştırılmış sonucu `cacheDir` altında disk JSON önbelleğine yaz ve `AndroidManifest.xml`'de `android:largeHeap="true"` tanımla.
2. **HTML Regex Backtracking Kilitlenmesi:**
   - `<tag ((?:\s+(?:"..."|[^>"'])*)*)>` gibi iç içe niceleyicili regex'ler gerçek EPUB'larda üstel geri izleme (*catastrophic backtracking*) yapıp TV işlemcisini dakikalarca kilitler. Tüm regex'leri `object` düzeyinde bir kez derle ve `((?:"[^"]*"|'[^']*'|[^<>"']+)*+)` gibi **possessive (`*+`) / lineer** desenler kullan (`>3 dk` kilitlenme → `~4.7 sn` ilk açılış, disk önbelleğinden `0.17 sn`).
3. **`720p` TV Viewport (`1280×720` / ~`960px` CSS px) ve `tv-mode` Ölçeklemesi:**
   - `html.tv-mode { font-size: 18px }` ile Tailwind'in `lg:` (`1024px+` / `64rem`) kırılma noktası birçok `720p` TV'de tetiklenmez; yan yana split-screen panelleri (`ReadAndListenView`) `md:grid-cols-12` yap.
   - Oynatıcı alt barında `w-1/3` sabit genişlik kullanmak sağdaki ~8 ikonu merkezdeki oynat butonunun üstüne bindirir → sol bilgi alanına `flex-1 min-w-0`, orta ve sağ kontrollere `shrink-0` ver.
   - Tam ekran modal/oynatıcılara `overflow-y-auto` ekle, masaüstü kısayol rozetlerini (`Ctrl K`) TV'de gizle.
4. **Ses–Kitap Senkronizasyonu (`ReadAndListenView`):**
   - Kitap başındaki `Künye/İçindekiler` ve sonundaki `Notlar/Kısaltmalar/Kaynakça/Dizin` bölümlerini senkron toplamından çıkar (aksi halde oranı %10–25 ileri atıp seslendirilen metni ekranın üstünde bırakır).
   - `scrollHeight * ratio` yerine render edilmiş DOM `<p>` bloklarının karakter toplamıyla hedef paragrafı bul, `clientHeight * 0.35` pay bırakarak ortala, smooth-scroll çakışmasını önlemek için `>= 1600ms` throttle + `75px` eşik uygula, kullanıcı manuel kaydırdığında `autoSync`'i otomatik duraklat ve kalibrasyon (`-30s` / `Buraya Eşitle` / `+30s`) sun.

### 10.8 Gerçek TV & Emülatörde ADB Test İpuçları
- **Canlı Kurulum & API Ölçümü:** TV'de Geliştirici Seçenekleri + Ağ Hata Ayıklama açıkken `adb connect <TV_IP>:5555` ile doğrudan yükle; `adb forward tcp:38422 tcp:38421` ile TV'deki yerel API uçlarını (`curl`, `time`) doğrudan Mac'ten test et.
- **TV `screencap` Bozuk PNG Başlığı:** Bazı MediaTek/Realtek TV'lerde `adb exec-out screencap -p` PNG başına metin uyarı satırı basıp görüntüyü bozar. Her zaman `adb shell screencap -p /sdcard/shot.png && adb pull /sdcard/shot.png && adb shell rm /sdcard/shot.png` kullan.
