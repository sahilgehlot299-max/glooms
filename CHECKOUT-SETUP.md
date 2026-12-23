# GLOOMS secure checkout setup

The order flow uses Supabase Phone OTP for verified sign-in, Razorpay Checkout for the online payment methods enabled on the merchant account, and an optional cash-on-delivery choice. Payment credentials and payment verification stay on the server.

## 1. Create and configure Supabase

1. Create a Supabase project and enable **Phone** and **Email** under **Authentication → Sign In / Providers**. Email accounts use password login; configure email confirmation if you want new members to verify their address.
2. Configure an SMS provider and OTP message template in Supabase for secure checkout and order tracking. SMS delivery may require a paid provider/account.
3. For WhatsApp account login, configure Twilio WhatsApp delivery in Supabase Phone Auth, including the WhatsApp sender and approved message template. Keep the Twilio credentials in Supabase's provider settings; they do not belong in the website or Render environment. The login form sends OTP requests through Supabase Auth's WhatsApp channel, so delivery will not work until this provider setup is complete.
4. Copy the project URL and anon/public key from **Project Settings → API**.
5. Copy the **service_role** key from the same settings page. Keep it private; never put it in browser code or commit it.
6. Open the Supabase SQL Editor and run [`supabase/schema.sql`](./supabase/schema.sql).
7. Configure the project's site URL and allowed redirect URLs for your local development address and production domain. New-account confirmation emails redirect back to the page where the customer signed up.
8. For signup confirmation and password-reset emails, configure a verified sender and custom SMTP under Supabase **Authentication → SMTP Settings**. This is separate from the server SMTP settings below.

The catalog offers 25 ml bottles at ₹199 (MRP ₹279) and a four-bottle combo with four 10 ml bottles (40 ml total) at ₹299 (MRP ₹499). If the Supabase project already has an earlier catalog, run the updated `supabase/schema.sql` to sync product names and prices before restarting the app.

## 2. Configure Razorpay

1. Create a Razorpay merchant account and start with its **test** API keys.
2. Enable and complete any account checks for UPI, cards, netbanking, and wallets you want to offer. Razorpay Checkout displays the methods enabled for the account and transaction.
3. Configure a webhook pointing to `https://your-domain.example/api/webhooks/razorpay` and subscribe it to `payment.captured`. Add the webhook secret to the server environment.
4. Set up capture/settlement and refund policies in Razorpay. The server captures authorized payments and the webhook reconciles captured payments if checkout closes before the browser callback finishes.
5. Use live keys only after test orders and delivery workflows have been verified.

## 3. Configure and run the store

1. Copy `.env.example` to `.env`:

   ```powershell
   Copy-Item .env.example .env
   ```
2. Fill in the Supabase project URL, anon key, service-role key, Razorpay key ID, Razorpay key secret, and webhook secret. Keep `.env` private; it is excluded from Git.
3. Install the server dependencies and start the app:

   ```powershell
   npm install
   npm start
   ```

4. Open the local URL printed by the server (by default `http://localhost:3000`). Do not open the HTML as a `file://` URL or serve it from a static-only host: authentication, order persistence, and server-verified payment need the Node API.
5. Before taking real orders, deploy the Node server and Supabase database with HTTPS, configure environment secrets in the hosting provider, set the production origin, and run end-to-end test orders. If the website is hosted separately, configure its `/api` path to proxy to the Node server. Set `APP_ORIGIN` to the exact HTTPS site origin.

Customers can create an account or log in with email/password or WhatsApp OTP from the account dialog. Email authentication requires Supabase configuration; WhatsApp login additionally requires the WhatsApp provider setup above. To place an order, customers verify a phone number by SMS, enter a name and Indian delivery address/PIN code, then pay online or choose COD. The server recalculates prices from its own catalog, stores each order, verifies Razorpay signatures and captured payments, and binds orders to the authenticated Supabase account. `APP_ORIGIN` must match the store's exact public origin; cross-origin order requests are rejected.

### Deploy on Render

The repository includes [`render.yaml`](./render.yaml) for a free Render web service. Push the project to a Git provider, then create a Render Blueprint from that repository and provide `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` as Render environment values. Never commit these credentials. Render's `RENDER_EXTERNAL_URL` is used as the app origin by default; set `APP_ORIGIN` in the Render dashboard if using a custom domain. Add Razorpay credentials in the dashboard to enable online payments. The free service may sleep when idle, so use a paid instance before relying on it for production orders or payment webhooks.

The storefront and API must be served by the same Render **Web Service**. After deployment, open `https://your-service.onrender.com/api/config`; it should return JSON, not the storefront HTML. If the storefront reports that an API request returned a webpage, check that the service is not a Static Site, its root directory contains this `server.js` and `package.json`, its start command is `npm start`, and the blueprint has been redeployed. The Render health check uses `/api/config` to detect this routing problem.

After deployment, add the Render URL (and any custom domain) to Supabase Auth's site URL and allowed redirect URLs. Apply the database schema and verify sign-in, address saving, COD orders, and Razorpay test payments before accepting real orders. A custom domain must be a registered domain with its DNS configured; a name such as “Glooms” alone is not a domain.

## 4. Set up administrator access

1. Sign up for a regular customer account on the live store and confirm its email.
2. Set `ADMIN_EMAIL` to that account's email in the server's private environment.
3. Run `npm run admin:promote` in the project directory. The script grants the server-verified `admin` role using the service-role key; do not expose that key to the browser.
4. Sign out and back in so Supabase issues a token with the updated role, then open `/admin`.

The admin page manages products, orders, customers, reviews, contact enquiries, and newsletter subscriptions. Product image upload is optional: configure all three Cloudinary values in `.env.example` on the server to enable it. The dashboard remains usable with local or remote image URLs if Cloudinary is not configured.

## 5. Email and newsletter configuration

The store has two email delivery paths:

1. **Authentication email** (signup confirmation and password reset): configure SMTP in Supabase **Authentication → SMTP Settings** with a verified sender address.
2. **Store email** (order status updates and newsletter confirmation/unsubscribe): set these server environment variables in `.env` locally or the Render service's **Environment** settings:

   ```text
   SMTP_HOST=
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=
   SMTP_PASSWORD=
   EMAIL_FROM=
   ```

   Use the SMTP host, port, username, and password from your email provider. Set `SMTP_SECURE=true` for implicit TLS (commonly port 465); for STARTTLS (commonly port 587), use `SMTP_SECURE=false`. `EMAIL_FROM` must be a sender address verified with that provider. These server variables are separate from Supabase's SMTP settings, even if both use the same provider account.

   If the server SMTP variables are missing, store emails are skipped and a warning is logged; order and newsletter data still work. Configure them before relying on email notifications.

Newsletter unsubscribe links in confirmation emails are signed with `NEWSLETTER_TOKEN_SECRET`; when it is blank, the server uses `SUPABASE_SERVICE_ROLE_KEY`. Set a separate random secret if you want to rotate newsletter tokens without rotating the Supabase key. Customers can unsubscribe from the link in their email or from the same browser where they subscribed.

## 6. Tests and API

Run the local automated checks with `npm test`. The API endpoint list and authentication expectations are in [`API.md`](./API.md). Database-backed paths require applying the SQL schema and configuring Supabase; email, payment, and Cloudinary integrations require their respective provider credentials for live verification.
