# GLOOMS API

All API routes are served by the Node app under `/api`. JSON request bodies are expected for write routes. Customer routes require a Supabase access token; order creation and payment verification additionally require verified phone authentication. Admin routes require a Supabase user with `app_metadata.role = "admin"`.

Standard fragrances are sold in 25 ml bottles for ₹199 (MRP ₹279). The four-bottle combo contains four 10 ml bottles (40 ml total) for ₹299 (MRP ₹499). Checkout always calculates the current amount from the server-side catalog.

## Store and customer

| Method | Route | Access | Purpose |
|---|---|---|---|
| GET | `/api/config` | Public | Public Supabase and Razorpay configuration |
| GET | `/api/products` | Public | Product catalog; supports `search`, `category`, `featured=true`, and `sort` query parameters |
| GET | `/api/products/:productId/reviews` | Public | Approved product reviews |
| POST | `/api/contact` | Public, rate-limited | Submit a contact enquiry |
| POST | `/api/newsletter` | Public, rate-limited | Subscribe an email address |
| POST | `/api/newsletter/unsubscribe` | Signed token, rate-limited | Unsubscribe using `{ "token": "..." }` |
| GET / PATCH | `/api/profile` | Customer | Read or update the signed-in customer's profile and saved addresses |
| GET / PUT | `/api/cart` | Customer | Read or replace the signed-in customer's cart |
| GET | `/api/orders` | Customer | Read the signed-in customer's order history |
| POST | `/api/reviews` | Customer | Submit a review for moderation |
| POST | `/api/orders/create` | Phone-verified customer | Create a COD order or a Razorpay order for UPI payment |
| POST | `/api/orders/verify-payment` | Phone-verified customer | Verify a Razorpay payment |
| POST | `/api/webhooks/razorpay` | Razorpay signature | Process captured or failed payment events |

Supabase Auth handles email/password registration and login, WhatsApp OTP login, email confirmation, and password reset directly from the browser client. Secure checkout and order tracking use phone verification by SMS.

## Administrator

Every `/api/admin/*` route requires administrator authorization.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/admin/overview` | Store metrics |
| GET | `/api/admin/customers` | Customer list |
| GET / POST | `/api/admin/products` | List or create products |
| PATCH / DELETE | `/api/admin/products/:productId` | Update or delete a product |
| POST | `/api/admin/cloudinary-signature` | Issue a short-lived upload signature |
| GET | `/api/admin/orders` | Search and filter orders |
| PATCH | `/api/admin/orders/:orderId/status` | Update order status |
| GET | `/api/admin/reviews` | List reviews |
| PATCH | `/api/admin/reviews/:reviewId` | Moderate a review |
| GET | `/api/admin/contacts` | List contact enquiries |
| GET | `/api/admin/newsletter` | List newsletter subscribers |

See [`CHECKOUT-SETUP.md`](./CHECKOUT-SETUP.md) for credentials, database setup, and admin role promotion.
