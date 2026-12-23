# GLOOMS

GLOOMS is a perfume storefront served by an Express/Node.js app. It uses Supabase for authentication and persistent store data, with optional Razorpay checkout, SMTP notifications, and Cloudinary product image uploads.

## Quick start

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env` and configure the Supabase URL, anon key, and service-role key.
3. Apply [`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL Editor.
4. Run `npm install` and `npm start`.
5. Open `http://localhost:3000`.

Use [`CHECKOUT-SETUP.md`](./CHECKOUT-SETUP.md) for Supabase, Razorpay, administrator, email, and deployment setup. Do not serve the HTML as a static-only page: customer data and checkout depend on the Node API.

## Project files

- `glooms_scents_beyond_the_living.html` — storefront UI.
- `server.js` — Express API, authentication checks, admin routes, and checkout.
- `admin.html` — administrator dashboard, served at `/admin`.
- `supabase/schema.sql` — database schema and initial product catalog.
- [`API.md`](./API.md) — API route reference.
- `server.test.js` — automated server tests (`npm test`).
