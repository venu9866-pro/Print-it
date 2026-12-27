# Print-it — Worldwide QR Print Queue & Android APK

A complete, standalone web app + backend + Android APK wrapper built from scratch for Xerox and print shops worldwide.

## Exact App Flow
1. **Shopkeeper opens the app → Login screen FIRST**, with a clear **New to Print-it? Sign up** card and button directly underneath.
2. **Sign up** (Email + Password) → redirected straight to **Log in** with your email pre-filled.
3. **First login → Shop Setup:** enter **Your name** and **Shop name** → click **Generate QR**.
4. **Shop QR Ready:** print the A4 counter poster, save the PNG image, copy the link, or share on WhatsApp.
5. **Customers scan the QR** with any phone camera — **no app install and no login needed** — upload photos or large documents (PDF, Word, Excel, PowerPoint, text) with live MB + `%` progress, and get a 4-character token with live status updates.
6. **Shopkeeper sees every order in "My Queue"** (auto-refreshes every 5 seconds with sound alert + search bar) with actions to:
   - **Print** (opens Android/browser print dialog for photos with copies & paper size; opens/downloads PDFs & docs for printing)
   - **Approve**
   - **Share** (native mobile Web Share sheet to send files directly to HP Smart, Epson iPrint, Nokoprint, WhatsApp, etc.)
   - **Reject**
   - **Mark printed** / **Delete files**

## Large Storage (20 GB+) & 24-Hour Auto-Delete
- **24-hour auto-delete (uploaded files ONLY):**
  - Hourly scheduled function `netlify/functions/cleanup-expired.mts` (`schedule: "0 * * * *"`, UTC) deletes uploaded customer file objects/chunks and incomplete `draft` uploads older than **24 hours**.
  - On-access expiry checks in `netlify/functions/print-api.mts` immediately mark expired jobs as deleted and return `410` on expired downloads.
  - **Login accounts (`users/`), shop details (`shops/`), and 30-day sessions (`sessions/`) are NEVER deleted.**
- **Zero-config built-in storage (Netlify Blobs):**
  - Works immediately after deploying — no extra accounts or keys needed.
  - Uploads in **3 MB chunks** (bypassing the 4 MB / 6 MB single-request limit) with retry and resume support.
  - Downloads files larger than **18 MB** chunk-by-chunk automatically (bypassing Netlify's 20 MB streamed response cap).
  - *Honest limit:* Netlify's free plan uses a shared **300 credits/month** pool (bandwidth costs 20 credits/GB), so Netlify Blobs alone is not a 20 GB free plan.
- **Upgrade to true 20 GB+ direct storage (Cloudflare R2 — recommended for worldwide launch):**
  - Cloudflare R2 gives **10 GB/month FREE** and **\$0.00/GB download/egress fees** — beyond 10 GB it's **\$0.015/GB-month** (so **20 GB is ~\$0.15/month**).
  - Single files upload/download directly between browser and R2 (up to **5 GB per file**), skipping Netlify Function bandwidth limits completely.

---

## Step 1: Deploy the Website on Netlify (Free)
> **Important:** Do **not** use Netlify Drop — drag-and-drop ignores `package.json` and will not deploy `netlify/functions/`.

1. Create a new GitHub repository (e.g. `printit-world`) and upload the contents of this folder (root files `netlify.toml`, `package.json`, `netlify/`, `public/`).
2. In [Netlify](https://app.netlify.com/), click **Add new project → Import an existing project** and select `printit-world`.
3. Netlify reads `netlify.toml` automatically (`publish = "public"`, `functions = "netlify/functions"`). Click **Deploy**.
4. You now have a live HTTPS URL like `https://your-site-name.netlify.app/`.

*(To update your existing `soft-queijadas-be73b7` site instead, link that project to the new `printit-world` repo under Project configuration → Build & deploy → Repository.)*

---

## Step 2: Connect Cloudflare R2 for 20 GB+ Storage (Optional, Recommended)
1. In Cloudflare Dashboard → **R2 Object Storage** → **Create bucket** (e.g. `printit-uploads`).
2. Add a **CORS policy** on the bucket (replace with your real Netlify domain):
   ```json
   [
     {
       "AllowedOrigins": ["https://your-site-name.netlify.app"],
       "AllowedMethods": ["PUT", "GET", "HEAD"],
       "AllowedHeaders": ["Content-Type"],
       "ExposeHeaders": ["ETag", "Content-Length"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
3. Add a **Lifecycle rule** on the bucket: delete objects under prefix `uploads/` after **1 day** (extra guarantee for orphaned uploads).
4. Create an **R2 API Token** with **Object Read & Write** scoped to `printit-uploads`.
5. In Netlify → **Project configuration → Environment variables**, add (scoped to **Functions**):
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET_NAME` (e.g. `printit-uploads`)
   - `MAX_STORAGE_GB` (optional, defaults to `20`)
6. Trigger a redeploy in Netlify. The app automatically switches to **Cloudflare R2 (direct)** mode with zero code changes!

---

## Step 3: Build Your Worldwide Android APK (`Print-it.apk`)
The ready-to-build Android wrapper is inside [`android-apk/`](android-apk/).

1. Open `android-apk/app/src/main/java/com/printit/app/MainActivity.java` and update these two lines to your live Netlify domain:
   ```java
   public static final String APP_URL = "https://your-site-name.netlify.app/";
   private static final String ALLOWED_HOST = "your-site-name.netlify.app";
   ```
2. Build in the cloud (no Android Studio needed):
   - Push the `android-apk/` contents (including `.github/workflows/build-apk.yml`) to a GitHub repo.
   - Open the **Actions** tab → **Build Print-it APK** → download `Print-it.apk` from Artifacts!
   - Or open `android-apk/` in **Android Studio** and click **Build → Build APK(s)**.
3. Whenever you later update the website on Netlify, **every installed `Print-it.apk` updates automatically** — no APK rebuild needed.

## Publishing to Google Play Store
Before uploading to Google Play:
- Generate a private upload keystore with `keytool`.
- Configure `signingConfig` in `android-apk/app/build.gradle`.
- Build an `.aab` with `gradle bundleRelease`.
